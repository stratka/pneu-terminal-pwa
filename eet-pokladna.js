// Napojeni EET do pokladny: nastaveni a certifikat, evidence trzeb, opakovane odesilani, storno.
// Kazda trzba ma vlastni zaznam v IndexedDB (kv, klic „eet:<cislo>"), aby ji neprepsalo
// ulozeni zakazky. Udaje trzby (rec.t) se po zalozeni nemeni — stat podle nich pozna,
// ze jde o opakovane zaslani, a nezaeviduje ji dvakrat.

// Ostry provoz je schvalne vypnuty primo v kodu. Zapnout az na Tomasovo vyslovne ano.
const EET_OSTRY_POVOLEN = false;
const EET_LIMIT_ODEZVY = 8000;              // mezni doba odezvy, zakon chce nejmene 2 s
const EET_LHUTA = 48 * 3600 * 1000;         // § 20: dodatecne odeslani do 48 hodin
const EET_PLATBY = [['hotove', 'HOTOVĚ'], ['qr', 'QR KÓD'], ['karta', 'KARTA'], ['prevod', 'NA FAKTURU']];

async function eetNastaveni() { return await db.getKV('eet_nastaveni', null); }

function eetPripraveno(n) {
  return !!(n && n.zapnuto && n.klic && n.cert && n.jednotka && n.pokladna
    && (n.prostredi === 'test' || (EET_OSTRY_POVOLEN && n.eic === 'CZ' + settings.ico)));
}

function eetZaznamy() {
  return new Promise((ok, chyba) => {
    const req = db._db.transaction('kv').objectStore('kv').getAll(IDBKeyRange.bound('eet:', 'eet:￿'));
    req.onsuccess = () => ok(req.result.sort((a, b) => a.zalozeno - b.zalozeno));
    req.onerror = () => chyba(req.error);
  });
}
const eetUloz = rec => db.setKV('eet:' + rec.id, rec);

// Certifikat (.p12) z DIS+: soukromy klic se ulozi jako nevyvezitelny, heslo ani soubor
// se nikam neukladaji. Prostredi urcuje vydavatel certifikatu, rucne prepnout nejde.
async function eetNactiCertifikat(soubor, heslo) {
  if (typeof forge === 'undefined') await new Promise((ok, chyba) => {
    const s = document.createElement('script');
    s.src = './lib/forge.min.js'; s.onload = ok; s.onerror = () => chyba(new Error('Nenačetla se knihovna pro certifikát.'));
    document.head.appendChild(s);
  });
  let bin = ''; for (const b of new Uint8Array(await soubor.arrayBuffer())) bin += String.fromCharCode(b);
  let p12;
  try { p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(bin), false, heslo); }
  catch (e) { throw new Error('Soubor nejde otevřít — špatné heslo, nebo to není certifikát .p12.'); }
  const tasky = typ => (p12.getBags({ bagType: typ })[typ] || []);
  const o = forge.pki.oids;
  const klicBag = tasky(o.pkcs8ShroudedKeyBag).concat(tasky(o.keyBag))[0];
  const cert = klicBag && tasky(o.certBag).map(b => b.cert).find(c => c && c.publicKey.n.equals(klicBag.key.n));
  if (!cert) throw new Error('V souboru chybí certifikát nebo jeho klíč.');
  const eic = (cert.subject.getField('CN') || {}).value || '', vydavatel = (cert.issuer.getField('CN') || {}).value || '';
  if (!/^CZ\d{8,10}$/.test(eic)) throw new Error('Tohle není pokladní certifikát EET.');
  const naBajty = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const pkcs8 = naBajty(forge.asn1.toDer(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(klicBag.key))).getBytes());
  const klic = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  pkcs8.fill(0);
  const prostredi = /playground/i.test(vydavatel) ? 'test' : 'ostre';
  if (prostredi === 'ostre' && eic !== 'CZ' + settings.ico) throw new Error(`Certifikát patří ${eic}, pokladna jede na IČO ${settings.ico}.`);
  if (cert.validity.notAfter < new Date()) throw new Error('Certifikát už neplatí.');
  return { klic, cert: btoa(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()), eic, prostredi, plati_do: cert.validity.notAfter.getTime() };
}

async function eetZaloz({ cislo, castka, kdy = new Date(), druh = 'trzba', spz = '', platba = '', puvodni = null }) {
  const n = await eetNastaveni();
  if (!eetPripraveno(n)) return null;
  const rec = {
    id: cislo, druh, spz, platba, puvodni, zalozeno: kdy.getTime(), prostredi: n.prostredi, stav: 'ceka', pokusy: 0,
    t: EET.trzba({ eic: n.eic, jednotka: n.jednotka, pokladna: n.pokladna, cislo, kdy, castka }),
  };
  await eetUloz(rec);
  return rec;
}

const _eetOdesila = new Set();
async function eetOdesli(rec) {
  if (rec.stav === 'potvrzeno' || _eetOdesila.has(rec.id)) return rec;
  const n = await eetNastaveni();
  // Zkusebni trzba nesmi nikdy odejit do ostreho provozu a naopak
  if (!eetPripraveno(n) || n.prostredi !== rec.prostredi || n.eic !== rec.t.eic_popl) return rec;
  _eetOdesila.add(rec.id);
  try {
    const prvni = rec.pokusy === 0;
    rec.pokusy++; rec.posledni = Date.now();
    await eetUloz(rec);                       // zapsat pokus drive, nez odejde
    const r = await EET.odesli(rec.t, n, { prostredi: rec.prostredi, prvni, limit: EET_LIMIT_ODEZVY });
    rec.uuid = r.uuid; rec.transakce = r.transakce || null; rec.varovani = r.varovani;
    if (r.stav === 'potvrzeno') Object.assign(rec, { stav: 'potvrzeno', pok: r.pok, prijato: r.prijato, kod: null, popis: '' });
    else Object.assign(rec, { stav: r.stav === 'odmitnuto' ? 'odmitnuto' : 'ceka', kod: r.kod, popis: r.popis });
    await eetUloz(rec);
  } finally { _eetOdesila.delete(rec.id); }
  await eetStitek();
  return rec;
}

// Fronta: co nema potvrzeni, zkousi se kazdou minutu a po navratu internetu, od nejstarsi.
// Odmitnute (vada podpisu, certifikatu) jen jednou za hodinu, opakovani samo je nespravi.
let _eetFronta = false;
async function eetFronta(vse = false) {
  if (_eetFronta || !navigator.onLine) return;
  _eetFronta = true;
  try {
    const n = await eetNastaveni();
    for (const rec of await eetZaznamy()) {
      if (rec.stav === 'potvrzeno' || !n || rec.prostredi !== n.prostredi) continue;
      if (!vse && rec.stav === 'odmitnuto' && Date.now() - rec.posledni < 3600 * 1000) continue;
      const r = await eetOdesli(rec);
      if (r.stav === 'ceka' && r.pokusy) break;   // spojeni porad nejde, neblokovat dalsimi pokusy
    }
  } catch (e) { console.warn('EET fronta:', e); } finally { _eetFronta = false; }
  await eetZalohuj();
  await eetStitek();
}

// Potvrzene trzby se ukladaji i do datoveho repa. Jmeno souboru = cislo trzby,
// opakovany zapis GitHub odmitne (422), takze nic nepribude dvakrat.
async function eetZalohuj() {
  if (!GITHUB_TOKEN || IS_LOCAL_TEST) return;
  for (const rec of await eetZaznamy()) {
    if (rec.zalohovano || rec.stav !== 'potvrzeno') continue;
    const d = new Date(rec.zalozeno), cesta = `eet/${rec.prostredi}/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${rec.id}.json`;
    try {
      const r = await fetch(`https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${cesta}`, {
        method: 'PUT', headers: { Authorization: `token ${GITHUB_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: `EET ${rec.id}`, content: utf8ToB64(JSON.stringify(rec, null, 2)) }),
      });
      if (r.ok || r.status === 422) { rec.zalohovano = true; await eetUloz(rec); } else break;
    } catch (e) { break; }
  }
}

function eetPopis(rec) {
  if (!rec) return '';
  const test = rec.prostredi === 'test' ? ' (ZKUŠEBNÍ)' : '';
  if (rec.stav === 'potvrzeno') return `EET${test}: zaevidováno ✓`;
  if (rec.stav === 'odmitnuto') return `EET${test}: ODMÍTNUTO – ${rec.popis} (kód ${rec.kod}). Řekněte Tomášovi.`;
  return `EET${test}: čeká na odeslání, pokladna to zkouší sama. Nic neopakujte.`;
}

// Stitek v hlavicce: vzdy je videt, ze jde o zkusebni provoz, a kolik trzeb ceka
async function eetStitek() {
  const el = document.getElementById('eet-stav');
  if (!el) return;
  const n = await eetNastaveni();
  if (!eetPripraveno(n)) { el.style.display = 'none'; return; }
  const cekaji = (await eetZaznamy()).filter(r => r.stav !== 'potvrzeno' && r.prostredi === n.prostredi);
  const stari = cekaji.length ? Date.now() - Math.min(...cekaji.map(r => r.zalozeno)) : 0;
  const zle = cekaji.some(r => r.stav === 'odmitnuto') || stari > EET_LHUTA / 2;
  const konci = n.plati_do - Date.now() < 30 * 86400000;
  el.style.display = '';
  el.style.background = zle || konci ? '#c0392b' : cekaji.length ? '#e67e22' : n.prostredi === 'test' ? '#7f8c8d' : '#27ae60';
  el.textContent = `EET${n.prostredi === 'test' ? ' TEST' : ''}${cekaji.length ? ` · čeká ${cekaji.length}` : ' ✓'}${konci ? ' · KONČÍ CERTIFIKÁT' : ''}`;
}

// Tlacitka zpusobu platby v dokonceni zakazky; bez zapnuteho EET se nezobrazi nic
async function eetPlatbaHtml() {
  if (!eetPripraveno(await eetNastaveni())) return '';
  return `<div id="finish-platba" style="margin:8px 0;"><div style="font-size:14px;margin-bottom:4px;">Jak zákazník platí:</div>
    <div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap;">${EET_PLATBY.map(([k, t]) =>
      `<button type="button" class="btn" data-platba="${k}" style="background:#34495e;font-size:14px;padding:10px 14px;">${t}</button>`).join('')}</div></div>`;
}
function eetPlatbaZapoj(div) {
  const box = div.querySelector('#finish-platba');
  if (!box) return;
  box.onclick = e => {
    const b = e.target.closest('[data-platba]');
    if (!b) return;
    box.dataset.vybrano = b.dataset.platba;
    for (const x of box.querySelectorAll('[data-platba]')) x.style.background = x === b ? '#27ae60' : '#34495e';
  };
}

// Kolik jde jeste vratit ze zakazky (trzba minus dosavadni storna)
async function eetZbyva(cislo) {
  let hal = 0;
  for (const r of await eetZaznamy()) if (r.id === cislo || r.puvodni === cislo) hal += Math.round(Number(r.t.celk_trzba) * 100);
  return hal / 100;
}

async function eetStorno(cislo) {
  const vse = await eetZaznamy(), puvodni = vse.find(r => r.id === cislo && r.druh === 'trzba');
  if (!puvodni) return null;
  const zbyva = await eetZbyva(cislo);
  if (zbyva <= 0) { alert('Celá částka už je stornovaná.'); return null; }
  const zadano = prompt(`Kolik se zákazníkovi vrací? (nejvýš ${zbyva} Kč)`, String(zbyva));
  if (zadano === null) return null;
  const castka = Number(zadano.replace(/\s/g, '').replace(',', '.'));
  if (!(castka > 0) || castka > zbyva) { alert(`Zadejte částku od 0,01 do ${zbyva} Kč.`); return null; }
  if (!confirm(`Zaevidovat storno ${castka} Kč k tržbě ${cislo} (${puvodni.spz})?`)) return null;
  const poradi = vse.filter(r => r.puvodni === cislo).length + 1;
  const rec = await eetZaloz({ cislo: `${cislo}-S${poradi}`, castka: -castka, druh: 'storno', spz: puvodni.spz, puvodni: cislo });
  return rec && eetOdesli(rec);
}

async function renderAdminEET(container) {
  const n = await eetNastaveni(), vse = await eetZaznamy();
  const dnes = new Date(); dnes.setHours(0, 0, 0, 0);
  const denni = vse.filter(r => r.zalozeno >= dnes.getTime() && (!n || r.prostredi === n.prostredi));
  const soucet = denni.reduce((s, r) => s + Number(r.t.celk_trzba), 0);
  const pole = (id, popis, h, tip = '') => `<div class="admin-field"><label>${popis}</label><input type="text" id="${id}" value="${escHtml(h || '')}" placeholder="${tip}"></div>`;
  container.innerHTML = `<div style="max-width:640px;margin:0 auto;">
    <div style="padding:10px;border-radius:8px;margin-bottom:12px;color:#fff;background:${!n ? '#7f8c8d' : n.prostredi === 'test' ? '#7f8c8d' : '#27ae60'};">
      ${!n ? 'Certifikát není nahraný, EET je vypnuté.' : `<b>${n.prostredi === 'test' ? 'ZKUŠEBNÍ PROVOZ – tržby se státu neevidují' : 'OSTRÝ PROVOZ'}</b><br>EIČ ${n.eic}, certifikát platí do ${new Date(n.plati_do).toLocaleDateString('cs-CZ')}`}</div>
    <div class="admin-field"><label>Pokladní certifikát (.p12 z DIS+)</label><input type="file" id="eet-soubor" accept=".p12,.pfx"></div>
    <div class="admin-field"><label>Heslo k certifikátu (neukládá se)</label><input type="password" id="eet-heslo" autocomplete="off"></div>
    <button class="btn btn-blue" id="eet-nahrat">NAHRÁT CERTIFIKÁT</button>
    ${n ? `<div style="margin-top:14px;">${pole('eet-jednotka', 'Číslo evidenční jednotky (z DIS+)', n.jednotka)}
      ${pole('eet-pokladna', 'Označení tohoto přístroje (tablet a mobil musí mít každý jiné)', n.pokladna, 'TABLET')}
      <label style="display:block;margin:8px 0;"><input type="checkbox" id="eet-zapnuto" ${n.zapnuto ? 'checked' : ''}> Posílat tržby do EET</label>
      <button class="btn btn-green" id="eet-ulozit">ULOŽIT</button>
      <button class="btn btn-blue" id="eet-zkusit">OVĚŘIT SPOJENÍ</button>
      <button class="btn" id="eet-fronta" style="background:#e67e22;">ODESLAT ČEKAJÍCÍ</button></div>
    <h3 style="margin:16px 0 6px;">Dnes: ${denni.length} záznamů, ${soucet.toLocaleString('cs-CZ')} Kč</h3>
    <table class="orders-table"><thead><tr><th>Čas</th><th>Číslo</th><th>SPZ</th><th>Částka</th><th>Stav</th></tr></thead><tbody>
      ${vse.slice(-60).reverse().map(r => `<tr><td>${new Date(r.zalozeno).toLocaleString('cs-CZ')}</td><td>${escHtml(r.id)}</td><td>${escHtml(r.spz)}</td><td>${r.t.celk_trzba}</td><td>${r.stav === 'potvrzeno' ? '✓ ' + escHtml(r.pok) : escHtml(eetPopis(r))}</td></tr>`).join('')}
    </tbody></table>` : ''}</div>`;
  const q = s => container.querySelector(s), znovu = () => { if (window._adminChannel) window._adminChannel.postMessage('eet'); eetStitek(); return renderAdminEET(container); };

  q('#eet-nahrat').onclick = async () => {
    const f = q('#eet-soubor').files[0];
    if (!f) { alert('Vyberte soubor .p12.'); return; }
    try {
      const c = await eetNactiCertifikat(f, q('#eet-heslo').value);
      const stejne = n && n.eic === c.eic && n.prostredi === c.prostredi;
      await db.setKV('eet_nastaveni', Object.assign({ jednotka: '', pokladna: '', zapnuto: false }, stejne ? n : {}, c));
      alert('Certifikát je nahraný. Soubor .p12 teď z tabletu smažte.');
      znovu();
    } catch (e) { alert(e.message); }
  };
  if (!n) return;
  q('#eet-ulozit').onclick = async () => {
    const nove = Object.assign({}, n, { jednotka: q('#eet-jednotka').value.trim(), pokladna: q('#eet-pokladna').value.trim(), zapnuto: q('#eet-zapnuto').checked });
    try { EET.trzba({ eic: n.eic, jednotka: nove.jednotka, pokladna: nove.pokladna, cislo: '1', kdy: new Date(), castka: 1 }); }
    catch (e) { alert('Zkontrolujte číslo jednotky (jen číslice) a označení přístroje (bez diakritiky, nejvýš 20 znaků).'); return; }
    if (nove.zapnuto && !eetPripraveno(nove)) { alert('Ostrý provoz EET zatím není povolený.'); return; }
    await db.setKV('eet_nastaveni', nove);
    znovu();
  };
  // Overovaci mod: stat zpravu zkontroluje, ale trzbu nezaeviduje
  q('#eet-zkusit').onclick = async () => {
    if (n.prostredi !== 'test' && !EET_OSTRY_POVOLEN) { alert('Ostrý provoz EET zatím není povolený.'); return; }
    if (!n.jednotka || !n.pokladna) { alert('Nejdřív vyplňte a uložte jednotku a označení přístroje.'); return; }
    const t = EET.trzba({ eic: n.eic, jednotka: n.jednotka, pokladna: n.pokladna, cislo: 'OVERENI-' + Date.now(), kdy: new Date(), castka: 1 });
    const r = await EET.odesli(t, n, { prostredi: n.prostredi, overeni: true });
    const v = r.varovani.map(x => x.text).join('\n');
    alert(r.stav === 'overeno' ? 'Spojení, certifikát i údaje jsou v pořádku.' + (v ? '\n\nUpozornění: ' + v : '') : `Nepovedlo se: ${r.popis}${r.kod != null ? ` (kód ${r.kod})` : ''}`);
  };
  q('#eet-fronta').onclick = async () => { await eetFronta(true); znovu(); };
}

function eetStart() {
  eetStitek(); eetFronta();
  window.addEventListener('online', () => eetFronta());
  setInterval(eetFronta, 60 * 1000);
}
