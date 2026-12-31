// EET 2.0 (rozhrani v4, popis datoveho rozhrani 1.2b ze 16. 12. 2026).
// Zprava se sklada rovnou v kanonickem tvaru (Exclusive C14N): atributy podle abecedy,
// jmenne prostory jen tam, kde se poprve pouziji. Proto nesmi pribyt mezera ani radek.
const EET = (() => {
  const PROSTREDI = {
    test: 'https://pg.trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4',
    ostre: 'https://trzbyeet.gov.cz/eet/services/EETServiceSOAP/v4',
  };
  const NS = {
    soap: 'http://schemas.xmlsoap.org/soap/envelope/',
    eet: 'http://fs.gov.cz/eet/schema/v4',
    ds: 'http://www.w3.org/2000/09/xmldsig#',
    wsse: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
    wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
  };
  const C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  const X509 = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-x509-token-profile-1.0#X509v3';
  const B64 = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary';

  const bajty = t => new TextEncoder().encode(t);
  const b64 = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };

  // 2027-01-09T04:25:28+01:00 — mistni cas s posunem, bez zlomku sekundy
  function cas(d) {
    const n = (x, k = 2) => String(x).padStart(k, '0'), o = -d.getTimezoneOffset(), a = Math.abs(o);
    return `${n(d.getFullYear(), 4)}-${n(d.getMonth() + 1)}-${n(d.getDate())}T${n(d.getHours())}:${n(d.getMinutes())}:${n(d.getSeconds())}`
      + `${o < 0 ? '-' : '+'}${n(Math.floor(a / 60))}:${n(a % 60)}`;
  }

  function castka(kc) {
    const hal = Math.round(Number(kc) * 100);
    if (!Number.isFinite(hal)) throw new Error('EET: castka neni cislo');
    return hal === 0 ? '0.00' : (hal / 100).toFixed(2);   // nikdy -0.00
  }

  const MASKY = {
    eic_popl: /^CZ[0-9]{8,10}$/, id_jednotky: /^[1-9][0-9]{0,8}$/,
    id_pokl: /^[0-9a-zA-Z.,:;/#\-_ ]{1,20}$/, porad_cis: /^[0-9a-zA-Z.,:;/#\-_ ]{1,25}$/,
    dat_trzby: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/,
    celk_trzba: /^((0|-?[1-9]\d{0,7})\.\d\d|-0\.(0[1-9]|[1-9]\d))$/,
  };

  // Udaje, podle kterych stat pozna tutez trzbu. Vytvori se jednou pri dokonceni
  // zakazky a pri opakovanem odeslani se nesmi zmenit.
  function trzba({ eic, jednotka, pokladna, cislo, kdy, castka: kc }) {
    const t = {
      celk_trzba: castka(kc), dat_trzby: cas(kdy), eic_popl: eic,
      id_jednotky: String(jednotka), id_pokl: pokladna, porad_cis: String(cislo),
    };
    for (const k in MASKY) if (!MASKY[k].test(t[k])) throw new Error(`EET: neplatna hodnota ${k}: ${t[k]}`);
    return t;
  }

  const atributy = o => Object.keys(o).sort().map(k => ` ${k}="${o[k]}"`).join('');

  async function zprava(t, { klic, cert }, { prvni = true, overeni = false, uuid = crypto.randomUUID(), ted = new Date() } = {}) {
    const id = uuid.replace(/-/g, '').toUpperCase();
    const hlavicka = { dat_odesl: cas(ted), prvni_zaslani: prvni ? 'true' : 'false', uuid_zpravy: uuid };
    if (overeni) hlavicka.overeni = 'true';   // jen kontrola, trzba se nezaeviduje
    const body = `<soapenv:Body xmlns:soapenv="${NS.soap}" xmlns:wsu="${NS.wsu}" wsu:Id="id-${id}">`
      + `<v4:Trzba xmlns:v4="${NS.eet}"><v4:Hlavicka${atributy(hlavicka)}></v4:Hlavicka><v4:Data${atributy(t)}></v4:Data></v4:Trzba></soapenv:Body>`;
    const otisk = b64(await crypto.subtle.digest('SHA-256', bajty(body)));
    const signedInfo = `<ds:SignedInfo xmlns:ds="${NS.ds}"><ds:CanonicalizationMethod Algorithm="${C14N}"></ds:CanonicalizationMethod>`
      + `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>`
      + `<ds:Reference URI="#id-${id}"><ds:Transforms><ds:Transform Algorithm="${C14N}"></ds:Transform></ds:Transforms>`
      + `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>${otisk}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const podpis = b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', klic, bajty(signedInfo)));
    const xml = `<soapenv:Envelope xmlns:soapenv="${NS.soap}"><soapenv:Header><wsse:Security xmlns:wsse="${NS.wsse}" xmlns:wsu="${NS.wsu}" soapenv:mustUnderstand="1">`
      + `<wsse:BinarySecurityToken EncodingType="${B64}" ValueType="${X509}" wsu:Id="X509-${id}">${cert}</wsse:BinarySecurityToken>`
      + `<ds:Signature xmlns:ds="${NS.ds}" Id="SIG-${id}">${signedInfo}<ds:SignatureValue>${podpis}</ds:SignatureValue>`
      + `<ds:KeyInfo Id="KI-${id}"><wsse:SecurityTokenReference wsu:Id="STR-${id}"><wsse:Reference URI="#X509-${id}" ValueType="${X509}"></wsse:Reference></wsse:SecurityTokenReference></ds:KeyInfo>`
      + `</ds:Signature></wsse:Security></soapenv:Header>${body}</soapenv:Envelope>`;
    return { xml, uuid };
  }

  function odpoved(text, uuid) {
    const atr = (el, a) => { const m = text.match(new RegExp(`<(?:[\\w.-]+:)?${el}\\b([^>]*)>`)); const n = m && m[1].match(new RegExp(`\\b${a}="([^"]*)"`)); return n ? n[1] : null; };
    const varovani = [...text.matchAll(/<(?:[\w.-]+:)?Varovani\b[^>]*kod_varov="(\d+)"[^>]*>([^<]*)</g)].map(m => ({ kod: +m[1], text: m[2].trim() }));
    const vratil = atr('Hlavicka', 'uuid_zpravy'), pok = atr('Potvrzeni', 'pok'), kod = atr('Chyba', 'kod');
    if (pok && vratil && vratil.toLowerCase() === uuid.toLowerCase()) return { stav: 'potvrzeno', pok, test: atr('Potvrzeni', 'test') === 'true', prijato: atr('Hlavicka', 'dat_prij'), varovani };
    if (kod !== null) {
      const m = text.match(/<(?:[\w.-]+:)?Chyba\b[^>]*>([^<]*)</);
      // 0 = overovaci mod prosel; -1 a 8 = technicka porucha, poslat znovu; ostatni samo opakovani nespravi
      return { stav: kod === '0' ? 'overeno' : ['-1', '8'].includes(kod) ? 'opakovat' : 'odmitnuto', kod: +kod, popis: m ? m[1].trim() : '', varovani };
    }
    return { stav: 'opakovat', kod: null, popis: 'Nesrozumitelna odpoved', varovani };
  }

  async function odesli(t, klice, { prostredi = 'test', prvni = true, overeni = false, limit = 8000 } = {}) {
    const z = await zprava(t, klice, { prvni, overeni });
    const stop = new AbortController(), hodiny = setTimeout(() => stop.abort(), limit);
    try {
      const r = await fetch(PROSTREDI[prostredi], {
        method: 'POST', body: z.xml, signal: stop.signal, cache: 'no-store',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: 'http://fs.gov.cz/eet/OdeslaniTrzby' },
      });
      const text = await r.text();
      return Object.assign(odpoved(text, z.uuid), { uuid: z.uuid, http: r.status, transakce: r.headers.get('X-Global-Transaction-Id'), surova: text });
    } catch (e) {
      return { stav: 'opakovat', kod: null, popis: 'Bez spojeni: ' + e.message, uuid: z.uuid, varovani: [] };
    } finally { clearTimeout(hodiny); }
  }

  return { PROSTREDI, trzba, zprava, odpoved, odesli, cas, castka };
})();
if (typeof module !== 'undefined') module.exports = EET;
