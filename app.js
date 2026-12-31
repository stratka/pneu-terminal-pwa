/* ==========================================================================
   Pneuservis POS – PWA
   ========================================================================== */

// ---------------------------------------------------------------------------
// GitHub konfigurace
// ---------------------------------------------------------------------------
const GITHUB_REPO = 'stratka/pneu-terminal-pwa';
const GITHUB_CONFIG_PATH = 'config.json';
let GITHUB_TOKEN = localStorage.getItem('github_token') || '';

// ---------------------------------------------------------------------------
// Google Drive upload (pres Google Apps Script)
// ---------------------------------------------------------------------------
const GDRIVE_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyGUTDLoGN9L7Mi-quYLT3cb-DvpIiMAXVocMUkvga1b7GxBY4pmL_ft0E8_iNHMF_eoQ/exec';

// Lokalni testovani (python -m http.server apod.) — nic neposilat na Drive ani do data repa
const IS_LOCAL_TEST = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

async function uploadToDrive(blob, filename, type) {
  // type: 'faktura' nebo 'protokol'
  if (IS_LOCAL_TEST) {
    console.log(`Drive upload (${type}): ${filename} PRESKOCENO (lokalni test)`);
    return false;
  }
  try {
    const base64 = await blobToBase64(blob);
    const payload = JSON.stringify({ file: base64, name: filename, type: type, mime: 'application/pdf' });
    // Apps Script redirect vyzaduje no-cors + text/plain
    await fetch(GDRIVE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain' },
      body: payload,
    });
    console.log(`Drive upload (${type}): ${filename} odeslano`);
    return true;
  } catch (e) {
    console.warn('Drive upload failed:', e);
    return false;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = reader.result.split(',')[1];
      resolve(base64);
    };
    reader.readAsDataURL(blob);
  });
}

async function pushConfigToGitHub() {
  if (!GITHUB_TOKEN) {
    GITHUB_TOKEN = prompt('Zadej GitHub token (ulozi se do prohlizece, zadavas jen jednou):');
    if (!GITHUB_TOKEN) return false;
    localStorage.setItem('github_token', GITHUB_TOKEN);
    setTimeout(backupPendingOrders, 0); // dohnat zakazky porizene bez tokenu
  }

  const cfg = JSON.stringify({ services, settings, pricing, customWizards, pinnedItems, customSvgIcons }, null, 2);
  const content = btoa(unescape(encodeURIComponent(cfg)));

  // Ziskat aktualni SHA souboru a ulozit zalohu
  try {
    const meta = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_CONFIG_PATH}`, {
      headers: { 'Authorization': `token ${GITHUB_TOKEN}` }
    }).then(r => r.json());

    // Ulozit predchozi verzi jako zalohu
    if (meta.content) {
      localStorage.setItem('config_backup', atob(meta.content));
      localStorage.setItem('config_backup_time', new Date().toLocaleString('cs-CZ'));
    }

    const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_CONFIG_PATH}`, {
      method: 'PUT',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: 'Aktualizace konfigurace z administrace',
        content: content,
        sha: meta.sha
      })
    });

    if (!resp.ok) {
      const err = await resp.json();
      if (resp.status === 401) {
        localStorage.removeItem('github_token');
        GITHUB_TOKEN = '';
        alert('Token neni platny. Zkus to znovu.');
      } else {
        alert('Chyba pri ukladani: ' + (err.message || resp.status));
      }
      return false;
    }
    return true;
  } catch(e) {
    alert('Chyba pripojeni: ' + e.message);
    return false;
  }
}

async function revertConfigOnGitHub() {
  const backup = localStorage.getItem('config_backup');
  const backupTime = localStorage.getItem('config_backup_time') || '?';
  if (!backup) { alert('Zadna zaloha neni k dispozici.'); return false; }
  if (!confirm(`Vratit konfiguraci z: ${backupTime}?`)) return false;

  if (!GITHUB_TOKEN) {
    GITHUB_TOKEN = prompt('Zadej GitHub token:');
    if (!GITHUB_TOKEN) return false;
    localStorage.setItem('github_token', GITHUB_TOKEN);
    setTimeout(backupPendingOrders, 0); // dohnat zakazky porizene bez tokenu
  }

  const content = btoa(unescape(encodeURIComponent(backup)));
  try {
    const meta = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_CONFIG_PATH}`, {
      headers: { 'Authorization': `token ${GITHUB_TOKEN}` }
    }).then(r => r.json());

    const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_CONFIG_PATH}`, {
      method: 'PUT',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: 'Vraceni predchozi konfigurace',
        content: content,
        sha: meta.sha
      })
    });
    if (!resp.ok) { alert('Chyba pri vraceni.'); return false; }

    // Nacist vracena data do aplikace
    const cfg = JSON.parse(backup);
    services = cfg.services || services;
    settings = cfg.settings || settings;
    pricing = cfg.pricing || pricing;
    customWizards = cfg.customWizards || customWizards;
    renderTiles(); renderCart();
    return true;
  } catch(e) { alert('Chyba: ' + e.message); return false; }
}

// ---------------------------------------------------------------------------
// Zaloha objednavek na GitHub (privatni repo)
// ---------------------------------------------------------------------------
const GITHUB_DATA_REPO = 'stratka/pneu-terminal-data';

// Zakazky, ktere se prave nahravaji — at se jedna zakazka nenahraje dvakrat,
// kdyz se potka zaloha hned po dokonceni s dohanenim fronty.
const _zakazkyVZaloze = new Set();

async function backupOrderToGitHub(order) {
  if (!GITHUB_TOKEN || IS_LOCAL_TEST) return; // bez tokenu (a pri lokalnim testu) nezalohujeme
  const klic = order.id != null ? order.id : order.datum + '|' + order.spz;
  if (_zakazkyVZaloze.has(klic)) return;
  _zakazkyVZaloze.add(klic);

  try {
    const date = new Date();
    const fileName = `orders/${date.getFullYear()}/${String(date.getMonth()+1).padStart(2,'0')}/${Date.now()}.json`;
    const content = btoa(unescape(encodeURIComponent(JSON.stringify(order, null, 2))));

    const resp = await fetch(`https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${fileName}`, {
      method: 'PUT',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: `Objednavka ${order.spz || ''} ${order.datum || ''}`,
        content
      })
    });

    if (resp.ok) {
      order._backed_up = true;
    } else {
      order._backed_up = false;
    }
  } catch(e) {
    order._backed_up = false;
  } finally {
    _zakazkyVZaloze.delete(klic);
  }
}

// Dohnat nezalohovane zakazky. Driv se to delo JEN pri spusteni aplikace —
// zakazky z mobilu porizene pred zadanim tokenu (nebo bez internetu) pak
// lezely v telefonu, dokud se pokladna nezavrela a neotevrela, a pocitani aut
// je hlasilo jako auta bez uctenky (23. 10. 2026). Ted i po zadani tokenu,
// po navratu internetu a kazdych 5 minut.
let _dohanimZalohu = false;
async function backupPendingOrders() {
  if (!GITHUB_TOKEN || IS_LOCAL_TEST || _dohanimZalohu) return;
  _dohanimZalohu = true;
  try {
    const orders = await db.getOrders();
    for (const order of orders) {
      if (!order._backed_up) {
        await backupOrderToGitHub(order);
        if (order._backed_up && order.id) {
          // Aktualizovat v IndexedDB
          const tx = db._db.transaction('orders', 'readwrite');
          tx.objectStore('orders').put(order);
        }
      }
    }
  } catch(e) {
    console.warn('Dohnani zalohy zakazek selhalo:', e);
  } finally {
    _dohanimZalohu = false;
  }
}

// ---------------------------------------------------------------------------
// Ikony
// ---------------------------------------------------------------------------
const BUILTIN_SVG_ICONS = {
  pneumatika:  `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="12" y1="8" x2="12" y2="2"/><line x1="12" y1="16" x2="12" y2="22"/><line x1="8" y1="12" x2="2" y2="12"/><line x1="16" y1="12" x2="22" y2="12"/><line x1="9.2" y1="9.2" x2="5.2" y2="5.2"/><line x1="14.8" y1="14.8" x2="18.8" y2="18.8"/><line x1="14.8" y1="9.2" x2="18.8" y2="5.2"/><line x1="9.2" y1="14.8" x2="5.2" y2="18.8"/></svg>`,
  vyvazeni:    `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="3" x2="12" y2="21"/><line x1="4" y1="21" x2="20" y2="21"/><line x1="3" y1="7" x2="21" y2="7"/><polyline points="3,7 6,14 9,7"/><polyline points="15,7 18,14 21,7"/></svg>`,
  geometrie:   `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="22" x2="22" y2="22"/><line x1="2" y1="22" x2="12" y2="2"/><line x1="12" y1="2" x2="22" y2="22"/><path d="M16 22 A8 8 0 0 0 8 22"/></svg>`,
  olej:        `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h12l-1.5 6H7.5z"/><path d="M7.5 9 Q6 13 8 16 Q9.5 19 12 19 Q14.5 19 16 16 Q18 13 16.5 9"/><line x1="12" y1="3" x2="12" y2="1"/><line x1="10" y1="1" x2="14" y2="1"/></svg>`,
  olej2:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`,
  brzdy:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5"/><rect x="10.5" y="2" width="3" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="10.5" y="18" width="3" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="2" y="10.5" width="4" height="3" rx="1" fill="currentColor" stroke="none"/><rect x="18" y="10.5" width="4" height="3" rx="1" fill="currentColor" stroke="none"/></svg>`,
  diagnostika: `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7"/><line x1="15.5" y1="15.5" x2="21" y2="21"/></svg>`,
  klima:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="12" y1="2" x2="12" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/><line x1="19.1" y1="4.9" x2="4.9" y2="19.1"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/></svg>`,
  vymena:      `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`,
  uskladneni:  `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><line x1="3.27" y1="6.96" x2="12" y2="12.01"/><line x1="12" y1="22.08" x2="12" y2="12"/><line x1="20.73" y1="6.96" x2="12" y2="12.01"/></svg>`,
  myti:        `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 14 Q4 8 12 6 Q20 8 20 14"/><line x1="4" y1="14" x2="20" y2="14"/><line x1="8" y1="14" x2="7" y2="19"/><line x1="12" y1="14" x2="12" y2="20"/><line x1="16" y1="14" x2="17" y2="19"/></svg>`,
  baterie:     `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="7" width="18" height="11" rx="1.5"/><line x1="23" y1="11" x2="23" y2="14"/><line x1="7" y1="7" x2="7" y2="5"/><line x1="5" y1="5" x2="9" y2="5"/><line x1="14" y1="7" x2="14" y2="5"/><line x1="6" y1="12" x2="10" y2="12"/><line x1="14" y1="10" x2="14" y2="15"/><line x1="12" y1="12" x2="16" y2="12"/></svg>`,
  vzduch:      `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.59 4.59A2 2 0 1 1 11 8H2"/><path d="M10.59 19.41A2 2 0 1 0 12 16H2"/><path d="M15.73 7.73A2.5 2.5 0 1 1 17.5 12H2"/></svg>`,
  svetla:      `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="13,2 3,14 12,14 11,22 21,10 12,10" fill="currentColor" fill-opacity="0.3"/></svg>`,
  motor:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="13" height="9" rx="1"/><rect x="7" y="5" width="5" height="4" rx="1"/><line x1="16" y1="11" x2="21" y2="11"/><line x1="16" y1="14" x2="21" y2="14"/><line x1="3" y1="11" x2="0" y2="11"/><line x1="3" y1="14" x2="0" y2="14"/><line x1="9" y1="17" x2="9" y2="20"/><line x1="13" y1="17" x2="13" y2="20"/></svg>`,
  kapalina:    `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`,
  filtr:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="22,3 2,3 10,12.46 10,19 14,21 14,12.46" fill="currentColor" fill-opacity="0.3"/></svg>`,
  kolo:        `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><line x1="12" y1="6.5" x2="12" y2="10.5"/><line x1="12" y1="13.5" x2="12" y2="17.5"/><line x1="6.5" y1="12" x2="10.5" y2="12"/><line x1="13.5" y1="12" x2="17.5" y2="12"/><line x1="8.1" y1="8.1" x2="10.9" y2="10.9"/><line x1="13.1" y1="13.1" x2="15.9" y2="15.9"/><line x1="15.9" y1="8.1" x2="13.1" y2="10.9"/><line x1="10.9" y1="13.1" x2="8.1" y2="15.9"/></svg>`,
  klice:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="5" cy="12" r="4"/><line x1="9" y1="12" x2="22" y2="12"/><line x1="19" y1="9" x2="19" y2="15"/><line x1="22" y1="9" x2="22" y2="15"/></svg>`,
  naraz:       `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 17H3a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h11l5 3 1 4H3"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/></svg>`,
  default:     `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
};
let customSvgIcons = {};
let wizardBackStack = []; // stack funkci pro tlacitko Zpet

const TILE_COLORS = [
  "#2196F3","#4CAF50","#FF9800","#9C27B0",
  "#F44336","#00BCD4","#795548","#607D8B",
  "#E91E63","#3F51B5","#009688","#FFC107",
];

// ---------------------------------------------------------------------------
// Vychozi data
// ---------------------------------------------------------------------------
const DEFAULT_SERVICES = [];

const DEFAULT_SETTINGS = {
  firma:"Pneuservis s.r.o.",
  ico:"12345678",
  dic:"CZ12345678",
  adresa:"Hlavni 123, 110 00 Praha",
  telefon:"+420 123 456 789",
  email:"info@pneuservis.cz",
  banka_iban:"CZ6508000000192000145399",
  banka_bic:"GIBACZPX",
  mena:"CZK",
  dph_sazba:21,
  admin_password_hash:"c74dfc766e05ec9c8aea31b62d06171e959c727100423917d2f52943dc81ca3b",
  camera_url:"",
};

const DEFAULT_PRICING = {
  komplet:{
    "Osobni (plech)":{"R16":1100,"R17":1200},
    "Osobni (ALU)":{"R16":1300,"R17":1400,"R18":1500,"R19":1600,"R20":1800},
    "RunFlat / Profil < 50":{"R16":2000,"R17":2200,"R18":2400,"R19":2600,"R20":2800},
  },
  sada:{
    "Standardni":{"R16":1000,"R17":1100,"R18":1200,"R19":1300,"R20":1400,"R21":1500,"R22":1600},
  },
  defekt:{
    "Defekt do 6mm":300,
    "Defekt od 6mm (hribkem)":500,
    "Defekt v bocnici (hribkem)":600,
    "Netesnost kolem rafku":400,
  },
  dilci:{
    rozmerove:{
      "Demontaz + montaz 1ks disku z vozu":{"R16":100,"R17":100,"R18":100,"R19":125,"R20":150,"R21":200,"R22":250},
      "Demontaz 1ks pneumatiky z disku":{"R16":100,"R17":100,"R18":150,"R19":150,"R20":200},
      "Montaz 1ks pneumatiky na disk":{"R16":100,"R17":100,"R18":150,"R19":150,"R20":200},
    },
    suv_multiplier:2,
    pevne:{
      "TPMS":[
        {name:"Diagnostika TPMS",price:250},
        {name:"Programovani a vymena 1ks TPMS",price:1000},
      ],
      "Vyvazeni":[
        {name:"Vyvazeni 1ks pneumatiky",price:100},
        {name:"Pouziti zateze max 100g",price:50},
      ],
      "Manipulace":[
        {name:"Prevzeti 1ks pneu k likvidaci",price:25},
        {name:"Sleva prezuti 4ks bez vyvazeni",price:-150},
      ],
      "Olej a filtry":[
        {name:"Vymena oleje komplet",price:1200},
        {name:"Vymena oleje a filtru",price:1000},
        {name:"Vymena filtru (vzduch)",price:300},
        {name:"Vymena filtru (kabina/palivo)",price:500},
        {name:"Vymena akumulatoru",price:300},
      ],
      "Brzdy":[
        {name:"Kontrola brzd",price:350},
        {name:"Vymena kotoucu + desticky (naprava)",price:1000},
        {name:"Vymena brzd. desticek",price:750},
        {name:"Udrzba brzd",price:750},
      ],
      "Kontrola pred koupi":[
        {name:"Kontrola vozidla (provozovna)",price:3000},
        {name:"Kontrola vozidla (bazar)",price:4000},
        {name:"Kontrola vozidla (Ostrava)",price:4500},
      ],
      "Cisteni interieru":[
        {name:"Cisteni 2h (drobne)",price:2000},
        {name:"Cisteni 3h (hrube)",price:3000},
        {name:"Cisteni 4h (velmi hrube)",price:4000},
        {name:"Cisteni ozonem",price:500},
      ],
      "Klimatizace R134a":[
        {name:"Plneni klimatizace",price:900},
      ],
      "Testy":[
        {name:"Diagnostika",price:600},
        {name:"Test brzdove kapaliny",price:200},
        {name:"Test akumulatoru a alternatoru",price:300},
        {name:"Cteni chyb z jednotky",price:300},
        {name:"Nacteni pameti zavad DTC",price:500},
      ],
      "Ostatni":[
        {name:"Prirazka urgentni prace",price:500},
        {name:"Lepeni folii proti slunci",price:1500},
      ],
    },
  },
  priplatek_suv:200,
  sleva_bez_vyvazeni:-150,
  sleva_pneu_od_nas:-250,
};

// ---------------------------------------------------------------------------
// Databaze (IndexedDB wrapper)
// ---------------------------------------------------------------------------
class DB {
  constructor() {
    this._db = null;
  }
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('pneuservis', 3);
      req.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('orders')) {
          const os = db.createObjectStore('orders', { keyPath: 'id', autoIncrement: true });
          os.createIndex('datum', 'datum');
          os.createIndex('spz', 'spz');
        }
        if (!db.objectStoreNames.contains('invoices')) {
          db.createObjectStore('invoices', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('protocols')) {
          db.createObjectStore('protocols', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => { this._db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  }

  // Key-value store
  async getKV(key, defaultVal) {
    return new Promise((resolve) => {
      const tx = this._db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result !== undefined ? req.result : defaultVal);
      req.onerror = () => resolve(defaultVal);
    });
  }
  async setKV(key, val) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Orders
  async addOrder(order) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('orders', 'readwrite');
      const req = tx.objectStore('orders').add(order);
      req.onsuccess = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  async getOrders() {
    return new Promise((resolve) => {
      const tx = this._db.transaction('orders', 'readonly');
      const req = tx.objectStore('orders').getAll();
      req.onsuccess = () => resolve((req.result || []).reverse());
      req.onerror = () => resolve([]);
    });
  }

  // Invoice PDF blobs
  async saveInvoice(id, blob) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('invoices', 'readwrite');
      tx.objectStore('invoices').put({ id, blob, date: new Date().toISOString() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async getInvoice(id) {
    return new Promise((resolve) => {
      const tx = this._db.transaction('invoices', 'readonly');
      const req = tx.objectStore('invoices').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }
  async getAllInvoiceIds() {
    return new Promise((resolve) => {
      const tx = this._db.transaction('invoices', 'readonly');
      const req = tx.objectStore('invoices').getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }

  // Protocol PDF blobs
  async saveProtocol(id, blob) {
    return new Promise((resolve, reject) => {
      const tx = this._db.transaction('protocols', 'readwrite');
      tx.objectStore('protocols').put({ id, blob, date: new Date().toISOString() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async getProtocol(id) {
    return new Promise((resolve) => {
      const tx = this._db.transaction('protocols', 'readonly');
      const req = tx.objectStore('protocols').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
  }
  async getAllProtocolIds() {
    return new Promise((resolve) => {
      const tx = this._db.transaction('protocols', 'readonly');
      const req = tx.objectStore('protocols').getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }
}

const db = new DB();

// ---------------------------------------------------------------------------
// Stav aplikace
// ---------------------------------------------------------------------------
let services = [];
let settings = {};
let pricing = {};
let customWizards = []; // [ { name, icon, color, tree: { children: [...] } } ]
let pinnedItems = [];   // [ { name, price, icon, color, source } ]
let cart = {};          // { serviceIndex: qty }
let customItems = [];   // [ { name, price, qty, detail } ]
let currentSpz = '';
let photoDataUrl = null;
let pdfFontLoaded = false;

// ---------------------------------------------------------------------------
// Pomocne
// ---------------------------------------------------------------------------
function hashPassword(pwd) {
  // SHA-256 via SubtleCrypto
  const enc = new TextEncoder().encode(pwd);
  return crypto.subtle.digest('SHA-256', enc).then(buf => {
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('');
  });
}

function todayStr() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')}.${d.getFullYear()}`;
}

function nowStr() {
  const d = new Date();
  return `${todayStr()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
}

function dueStr() {
  const d = new Date(); d.setDate(d.getDate() + 14);
  return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')}.${d.getFullYear()}`;
}

function createPDF() {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const fontName = 'Roboto';
  if (pdfFontLoaded && window._pdfFontRegular) {
    doc.addFileToVFS('Roboto-Regular.ttf', window._pdfFontRegular);
    doc.addFont('Roboto-Regular.ttf', fontName, 'normal');
    doc.addFileToVFS('Roboto-Bold.ttf', window._pdfFontBold);
    doc.addFont('Roboto-Bold.ttf', fontName, 'bold');
    doc.setFont(fontName);
  }
  // Override setFont aby fungoval s undefined jako prvni argument
  const origSetFont = doc.setFont.bind(doc);
  doc.setFont = (name, style) => {
    if (!name || name === undefined) name = pdfFontLoaded ? fontName : 'helvetica';
    if (style === 'italic' && pdfFontLoaded) style = 'normal'; // Roboto nema italic, fallback
    return origSetFont(name, style);
  };
  return doc;
}

// Cislo faktury prideluje jedno spolecne pocitadlo v datovem repu (19. 11. 2026):
// drive si kazdy pristroj pocital sam a tablet s mobilem od 26. 10. vydaly 15 cisel
// OB-2026 dvakrat. Stejne jako u VS hlida soubeh GitHub podle sha (409/422) a druhy
// pristroj si vezme dalsi cislo. Kazda firma ma vlastni radu: FO Stratil (FA-),
// Sportistika (SP-), FO Baar (OB-) a STRATOSFERA (ST-) se nesmi michat; rok je soucasti rady, takze
// v novem roce zacne rada od 0001. Bez internetu (nebo bez tokenu) vraci null
// a faktura se nevystavi.
const FAKTURA_DATA_PATH = 'faktura_counter.json';
// Nejvyssi cislo vydane pred spolecnym pocitadlem — at prvni prideleni
// nezacne od 1 (OB-2026-0027 je posledni pouzite k 19. 11. 2026).
const FAKTURA_RADA_MIN = { 'OB-2026': 27 };

function fakturaPismena(firma = settings) {
  if (!firma.ico || firma.ico === '70620555') return 'FA';
  if (firma.ico === '87162296') return 'OB';
  if (firma.ico === '03067556') return 'ST';
  return 'SP';
}

function fakturaRada(firma = settings) {
  return `${fakturaPismena(firma)}-${new Date().getFullYear()}`;
}

// Nejvyssi cislo rady, ktere zna tenhle pristroj. Stare lokalni pocitadlo (do v3.7)
// nemelo rok a pocitalo jen v roce 2026, proto se bere jen pro rady 2026.
async function fakturaLokalniMax(rada, firma = settings) {
  let n = parseInt(await db.getKV(`invoice_posledni_${rada}`, 0)) || 0;
  if (rada.endsWith('-2026')) {
    const fo = !firma.ico || firma.ico === '70620555';
    const stary = fo ? 'invoice_counter' : `invoice_counter_${firma.ico}`;
    n = Math.max(n, parseInt(await db.getKV(stary, 0)) || 0);
  }
  return n;
}

async function pridelitCisloFaktury(firma = settings) {
  const rada = fakturaRada(firma);
  const minimum = Math.max(FAKTURA_RADA_MIN[rada] || 0, await fakturaLokalniMax(rada, firma));
  let n = null;
  if (IS_LOCAL_TEST) {
    n = Math.max(minimum, parseInt(localStorage.getItem(`faktura_test_${rada}`) || '0')) + 1;
    localStorage.setItem(`faktura_test_${rada}`, n);
  } else {
    if (!GITHUB_TOKEN || !navigator.onLine) return null;
    const headers = { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' };
    const url = `https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${FAKTURA_DATA_PATH}`;
    try {
      for (let pokus = 0; pokus < 10 && n === null; pokus++) {
        if (pokus) await new Promise(r => setTimeout(r, 150 + Math.random() * 450));
        const meta = await fetch(url, { headers, cache: 'no-store' });
        let data = {}, sha = null;
        if (meta.ok) {
          const m = await meta.json();
          sha = m.sha;
          data = JSON.parse(decodeURIComponent(escape(atob(m.content.replace(/\s/g, ''))))) || {};
        } else if (meta.status !== 404) {
          return null;
        }
        const nove = Math.max(minimum, parseInt(data[rada]) || 0) + 1;
        data[rada] = nove;
        data.zmeneno = new Date().toISOString();
        const body = { message: `Faktura ${rada}-${String(nove).padStart(4, '0')}`, content: utf8ToB64(JSON.stringify(data, null, 2) + '\n') };
        if (sha) body.sha = sha;
        const resp = await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (resp.ok) n = nove;
        else if (resp.status !== 409 && resp.status !== 422) return null;
      }
    } catch (e) {
      console.warn('Prideleni cisla faktury selhalo:', e);
      return null;
    }
    if (n === null) return null;
  }
  // Lokalni zrcadlo: kdyby se soubor v datovem repu ztratil, pristroj nespadne pod sve cislo.
  // Stare pocitadlo se drzi taky, at ani navrat na v3.7 nevyda uz pouzite cislo.
  await db.setKV(`invoice_posledni_${rada}`, n);
  if (rada.endsWith('-2026')) {
    const fo = !firma.ico || firma.ico === '70620555';
    const stary = fo ? 'invoice_counter' : `invoice_counter_${firma.ico}`;
    if ((parseInt(await db.getKV(stary, 0)) || 0) < n) await db.setKV(stary, n);
  }
  return `${rada}-${String(n).padStart(4, '0')}`;
}

const FAKTURA_BEZ_CISLA = 'Fakturu nejde vystavit — cislo faktury se prideluje pres internet.\n\nZkontrolujte internet a GitHub token a zkuste to znovu.';

async function nextProtocolNumber() {
  const year = new Date().getFullYear();
  const key = `protocol_counter_${year}`;
  let counter = await db.getKV(key, 0);
  // Pojistka: po resetu/vymene tabletu nezacinat znovu od 001, kdyz evidence uskladneni zna vyssi cislo
  try {
    for (const r of await uskladneniNacti()) {
      const k = uskladneniCisloKlic(r.cislo);
      if (k[0] === year && k[1] > counter) counter = k[1];
    }
  } catch(e) {}
  counter++;
  await db.setKV(key, counter);
  return `${year}-${String(counter).padStart(3,'0')}`;
}

function showSignaturePad(onDone) {
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:12px;">Podpis klienta</h2>
    <div style="text-align:center;margin-bottom:8px;font-size:13px;color:var(--text-muted);">Podepiste se prstem na plochu nize</div>
    <div style="display:flex;justify-content:center;">
      <canvas id="sig-canvas" width="600" height="250" style="background:#fff;border-radius:8px;border:2px solid #444;touch-action:none;cursor:crosshair;"></canvas>
    </div>
    <div style="display:flex;gap:10px;justify-content:center;margin-top:12px;">
      <button class="btn btn-green sig-ok" style="padding:12px 30px;font-size:15px;">POTVRDIT</button>
      <button class="btn btn-blue sig-clear" style="padding:12px 20px;font-size:15px;">SMAZAT</button>
      <button class="btn btn-red sig-skip" style="padding:12px 20px;font-size:15px;">PRESKOCIT</button>
    </div>
  `;

  const { overlay } = openModal(div, 'admin-modal');
  const canvas = div.querySelector('#sig-canvas');
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#000';

  let drawing = false;
  let hasDrawn = false;

  function getPos(e) {
    const rect = canvas.getBoundingClientRect();
    const t = e.touches ? e.touches[0] : e;
    return {
      x: (t.clientX - rect.left) * (canvas.width / rect.width),
      y: (t.clientY - rect.top) * (canvas.height / rect.height)
    };
  }

  canvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    hasDrawn = true;
    const p = getPos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = getPos(e);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  });
  canvas.addEventListener('pointerup', () => { drawing = false; });
  canvas.addEventListener('pointerleave', () => { drawing = false; });

  div.querySelector('.sig-clear').onclick = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasDrawn = false;
  };
  div.querySelector('.sig-skip').onclick = () => {
    overlay.remove();
    onDone(null);
  };
  div.querySelector('.sig-ok').onclick = () => {
    if (!hasDrawn) { alert('Nejprve se podepiste.'); return; }
    const dataUrl = canvas.toDataURL('image/png');
    overlay.remove();
    onDone(dataUrl);
  };
}

async function generateProtocolPDF(wizName, items, formData, signatureDataUrl, forcedProtoNo) {
  // forcedProtoNo: znovu-uskladneni po vydeji — stejne evidencni cislo, citac se nezvysuje
  const protoNo = forcedProtoNo || await nextProtocolNumber();
  const s = settings;
  const today = todayStr();

  const doc = createPDF();

  // Poradove cislo - velke, tucne, vpravo
  doc.setFont(undefined, 'bold');
  doc.setFontSize(36);
  doc.text(protoNo, 196, 22, { align: 'right' });

  // Hlavicka
  doc.setFont(undefined, 'bold');
  doc.setFontSize(18);
  doc.text('PŘEDÁVACÍ PROTOKOL', 14, 20);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(11);
  doc.text(`Uskladnění kol / pneu`, 14, 28);
  doc.setFontSize(10);
  doc.text(`Datum: ${today}`, 14, 36);

  // Dodavatel
  let y = 54;
  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Provozovatel:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  doc.text(s.firma || '', 14, y); y += 6;
  doc.text(`ICO: ${s.ico || ''}  DIC: ${s.dic || ''}`, 14, y); y += 6;
  doc.text(s.adresa || '', 14, y); y += 6;
  doc.text(`Tel: ${s.telefon || ''}  Email: ${s.email || ''}`, 14, y); y += 12;

  // Zakaznik + popis (z formData)
  const fdEntries = Object.entries(formData || {});
  // Rozdelit na zakaznicke udaje a popis uskladneni
  const customerKeys = ['jmeno','jméno','prijmeni','příjmení','jméno a příjmení','adresa','telefon','email','spz'];
  const customerFields = [];
  const descFields = [];
  for (const [key, val] of fdEntries) {
    if (customerKeys.some(ck => key.toLowerCase().includes(ck))) {
      customerFields.push([key, val]);
    } else {
      descFields.push([key, val]);
    }
  }

  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Zákazník:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  if (customerFields.length) {
    for (const [key, val] of customerFields) {
      doc.text(`${key}: ${val}`, 14, y); y += 6;
    }
  } else {
    doc.text('---', 14, y); y += 6;
  }
  y += 6;

  // Predmet uskladneni
  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Předmět uskladnění:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  if (descFields.length) {
    for (const [key, val] of descFields) {
      doc.text(`${key}: ${val}`, 14, y); y += 6;
    }
  }
  y += 4;

  // Cenova tabulka
  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Ceník:', 14, y);
  y += 8;

  doc.setFillColor(52, 73, 94);
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(10);
  doc.rect(14, y, 182, 8, 'F');
  doc.text('#', 17, y + 6);
  doc.text('Popis', 25, y + 6);
  doc.text('Cena', 172, y + 6);
  y += 10;

  doc.setTextColor(0, 0, 0);
  doc.setFont(undefined, 'normal');
  let totalPrice = 0;
  items.forEach((item, i) => {
    if (y > 250) { doc.addPage(); y = 20; }
    doc.text(String(i + 1), 17, y + 5);
    doc.text((item.name || '').substring(0, 60), 25, y + 5);
    doc.text(`${item.price || 0} Kč`, 175, y + 5);
    doc.rect(14, y, 182, 7);
    totalPrice += (item.price || 0);
    y += 7;
  });

  y += 5;
  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text(`Celkem: ${totalPrice} Kč`, 196, y, { align: 'right' });
  y += 14;

  // Podpisy
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  doc.text('Předávající (zákazník):', 14, y);
  doc.text('Přebírající (servis):', 110, y);
  y += 4;
  if (signatureDataUrl) {
    try { doc.addImage(signatureDataUrl, 'PNG', 14, y, 70, 28); } catch(e) {}
  }
  y += 30;
  doc.line(14, y, 85, y);
  doc.line(110, y, 196, y);
  y += 5;
  doc.setFontSize(9);
  doc.text('Podpis', 45, y, { align: 'center' });
  doc.text('Podpis', 150, y, { align: 'center' });

  // Paticka
  doc.setFont(undefined, 'italic');
  doc.setFontSize(8);
  doc.text(`${s.firma || ''} | ${s.adresa || ''} | Tel: ${s.telefon || ''}`, 105, 285, { align: 'center' });

  return { doc, protoNo };
}

function showProtocol(doc, protoNo, opts) {
  // opts (nepovinne): { filename, title, closeLabel, onClose } — pouziva evidence uskladneni
  opts = opts || {};
  const pdfBlob = doc.output('blob');
  const url = URL.createObjectURL(pdfBlob);

  // Ulozit do IndexedDB
  const protoFilename = opts.filename || `protokol_${protoNo}.pdf`;
  db.saveProtocol(protoFilename, pdfBlob);

  // Odeslat na Google Drive
  uploadToDrive(pdfBlob, protoFilename, 'protokol');

  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:12px;">${opts.title || `Predavaci protokol ${protoNo}`}</h2>
    <div style="text-align:center;margin-bottom:12px;">
      <iframe src="${url}" style="width:100%;height:55vh;border:1px solid #444;border-radius:8px;"></iframe>
    </div>
    <div style="display:flex;gap:10px;justify-content:center;">
      <button class="btn btn-blue proto-print" style="padding:12px 30px;font-size:15px;">TISK</button>
      <button class="btn btn-green proto-download" style="padding:12px 30px;font-size:15px;">STAHNOUT</button>
      <button class="btn ${opts.onClose ? 'btn-green' : 'btn-red'} proto-close" style="padding:12px 20px;font-size:15px;">${opts.closeLabel || 'ZAVRIT'}</button>
    </div>
  `;

  // S onClose nejde modal zavrit klikem vedle — navazujici krok nesmi propadnout
  const { overlay } = openModal(div, 'admin-modal', { noOutsideClose: !!opts.onClose });

  div.querySelector('.proto-print').onclick = () => {
    const win = window.open(url, '_blank');
    if (win) { win.onload = () => { win.print(); }; }
  };
  div.querySelector('.proto-download').onclick = () => {
    const a = document.createElement('a');
    a.href = url; a.download = protoFilename;
    a.click();
  };
  div.querySelector('.proto-close').onclick = () => {
    URL.revokeObjectURL(url);
    overlay.remove();
    if (opts.onClose) opts.onClose();
  };
}

// ---------------------------------------------------------------------------
// Evidence uskladnenych pneu (Prijem / Vydej)
// Hlavni kopie v IndexedDB (kv 'uskladneni_evidence'), synchronizace do
// privatniho data repa jako uskladneni.json. Zaznam = jedna sada pod jednim
// evidencnim cislem; klic pro slouceni = cislo + datum prijmu.
// ---------------------------------------------------------------------------
const USKLADNENI_KV = 'uskladneni_evidence';
const USKLADNENI_DATA_PATH = 'uskladneni.json';
let uskladneniSyncStav = ''; // posledni stav synchronizace pro zobrazeni v seznamu

function isUskladneniWizard(wiz) {
  if (!wiz || !wiz.protocol) return false;
  return wiz.icon === 'uskladneni' || normText(wiz.name).includes('uskladn');
}

// Mala pismena bez diakritiky — pro porovnani nazvu poli a hledani
function normText(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

// "17.10.2026 15:32" -> "20261017-1532" (do nazvu PDF)
function uskladneniRazitko(datum) {
  const m = String(datum).match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return String(Date.now());
  return `${m[3]}${m[2].padStart(2,'0')}${m[1].padStart(2,'0')}` + (m[4] ? `-${m[4].padStart(2,'0')}${m[5]}` : '');
}

// Prevest formular wizardu na pole zaznamu (nazvy poli se porovnavaji bez diakritiky)
function uskladneniZFormulare(formData) {
  const out = { jmeno: '', telefon: '', spz: '', vyrobce_rozmer: '', pocet_kusu: '', alu: false, plech: false, gumy: false };
  for (const [k, v] of Object.entries(formData || {})) {
    const n = normText(k);
    if (n.includes('jmeno') || n.includes('prijmeni')) out.jmeno = v;
    else if (n.includes('telefon')) out.telefon = v;
    else if (n.includes('spz')) out.spz = String(v).toUpperCase();
    else if (n.includes('vyrobce') || n.includes('rozmer')) out.vyrobce_rozmer = v;
    else if (n.includes('pocet')) out.pocet_kusu = v;
    else if (n === 'alu') out.alu = v === 'Ano';
    else if (n === 'plech') out.plech = v === 'Ano';
    else if (n === 'gumy') out.gumy = v === 'Ano';
  }
  return out;
}

// Opacny smer — predvyplnit jmeno, telefon a SPZ do formulare wizardu
function uskladneniPrefill(wiz, rec) {
  const prefill = {};
  for (const f of (wiz.fields || [])) {
    const n = normText(f.label);
    if (n.includes('jmeno') || n.includes('prijmeni')) prefill[f.label] = rec.jmeno || '';
    else if (n.includes('telefon')) prefill[f.label] = rec.telefon || '';
    else if (n.includes('spz')) prefill[f.label] = rec.spz || '';
  }
  return prefill;
}

function uskladneniKlic(r) { return `${r.cislo}|${r.datum_prijmu}`; }

// Razeni podle evidencniho cisla "2026-015" (rok, poradi), pak podle data prijmu
function uskladneniCisloKlic(cislo) {
  const m = String(cislo || '').match(/^(\d{4})-(\d+)/);
  return m ? [parseInt(m[1]), parseInt(m[2])] : [99999, 0];
}
function uskladneniDatumMs(datum) {
  const m = String(datum || '').match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  return m ? new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0)).getTime() : 0;
}
function uskladneniRadit(list) {
  return list.sort((a, b) => {
    const ka = uskladneniCisloKlic(a.cislo), kb = uskladneniCisloKlic(b.cislo);
    return (ka[0] - kb[0]) || (ka[1] - kb[1]) || (uskladneniDatumMs(a.datum_prijmu) - uskladneniDatumMs(b.datum_prijmu));
  });
}

// Slouceni dvou seznamu: podle klice, vyhrava novejsi 'zmeneno'; pri shode vydany zaznam
function uskladneniSluc(a, b) {
  const map = new Map();
  for (const r of [...(a || []), ...(b || [])]) {
    if (!r || !r.cislo) continue;
    const k = uskladneniKlic(r);
    const old = map.get(k);
    if (!old) { map.set(k, r); continue; }
    const to = old.zmeneno || '', tn = r.zmeneno || '';
    if (tn > to || (tn === to && r.stav === 'vydano' && old.stav !== 'vydano')) map.set(k, r);
  }
  return uskladneniRadit([...map.values()]);
}

// Jednoduchy zamek, aby se zapisy do kv neprekryvaly (cteni-uprava-zapis)
let _uskZamek = Promise.resolve();
function uskladneniZamek(fn) {
  const p = _uskZamek.then(fn, fn);
  _uskZamek = p.catch(() => {});
  return p;
}

async function uskladneniNacti() {
  const list = await db.getKV(USKLADNENI_KV, []);
  return Array.isArray(list) ? list : [];
}

// Ulozit/aktualizovat jeden zaznam (oznaci se jako nezalohovany) a spustit synchronizaci
async function uskladneniUpsert(rec) {
  rec.zmeneno = new Date().toISOString();
  rec._sync = false;
  await uskladneniZamek(async () => {
    const list = await uskladneniNacti();
    const k = uskladneniKlic(rec);
    const idx = list.findIndex(r => uskladneniKlic(r) === k);
    if (idx >= 0) list[idx] = rec; else list.push(rec);
    await db.setKV(USKLADNENI_KV, uskladneniRadit(list));
  });
  uskladneniSync(); // async, nezdrzuje UI
  return rec;
}

async function uskladneniPrijem(cislo, datum, formData, acc, filename, znovu) {
  const f = uskladneniZFormulare(formData);
  const velikost = (acc || []).map(a => a.label).join(' ');
  const cena = (acc || []).reduce((s, a) => s + (a.price || 0), 0);
  return uskladneniUpsert({
    cislo,
    datum_prijmu: datum,
    ...f,
    velikost,
    cena,
    stav: 'ulozeno',
    datum_vydani: null,
    protokol_prijem: filename,
    protokol_vydej: null,
    znovu_uskladneno: !!znovu,
    zdroj: 'tablet',
  });
}

// --- Synchronizace s data repem ---------------------------------------------
function b64ToUtf8(b64) { return decodeURIComponent(escape(atob(String(b64).replace(/\s/g, '')))); }
function utf8ToB64(text) { return btoa(unescape(encodeURIComponent(text))); }

async function uskladneniStahni() {
  const headers = { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' };
  const resp = await fetch(`https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${USKLADNENI_DATA_PATH}`, { headers, cache: 'no-store' });
  if (resp.status === 404) return { zaznamy: [], sha: null };
  if (!resp.ok) throw new Error(`GitHub ${resp.status}`);
  const meta = await resp.json();
  let b64 = meta.content;
  if (!b64 && meta.sha) {
    // Soubor nad 1 MB — contents API obsah nevraci, nacist pres blob
    const blob = await fetch(`https://api.github.com/repos/${GITHUB_DATA_REPO}/git/blobs/${meta.sha}`, { headers, cache: 'no-store' }).then(r => r.json());
    b64 = blob.content;
  }
  const data = b64 ? JSON.parse(b64ToUtf8(b64)) : [];
  return { zaznamy: Array.isArray(data) ? data : (data.zaznamy || []), sha: meta.sha };
}

function uskladneniBezInternich(list) {
  return list.map(r => { const c = { ...r }; delete c._sync; return c; });
}

let _uskSyncBezi = false, _uskSyncZnovu = false;
async function uskladneniSync() {
  if (IS_LOCAL_TEST) { uskladneniSyncStav = 'lokalni test – synchronizace vypnuta'; return false; }
  if (!GITHUB_TOKEN) { uskladneniSyncStav = 'vypnuta – chybi GitHub token'; return false; }
  if (_uskSyncBezi) { _uskSyncZnovu = true; return false; }
  _uskSyncBezi = true;
  let ok = false;
  try {
    for (let pokus = 0; pokus < 3 && !ok; pokus++) {
      const remote = await uskladneniStahni();
      const local = await uskladneniNacti();
      const remoteMap = new Map(remote.zaznamy.map(r => [uskladneniKlic(r), r]));
      const merged = uskladneniBezInternich(uskladneniSluc(local, remote.zaznamy));
      // Prazdnou evidenci nezapisovat (nezakladat prazdny soubor pred pocatecnim importem)
      const potrebaPush = merged.length > 0 && merged.some(m => {
        const r = remoteMap.get(uskladneniKlic(m));
        return !r || (r.zmeneno || '') !== (m.zmeneno || '') || r.stav !== m.stav;
      });

      if (potrebaPush) {
        const body = { message: `Uskladneni: ${merged.length} zaznamu`, content: utf8ToB64(JSON.stringify({ verze: 1, aktualizovano: new Date().toISOString(), zaznamy: merged }, null, 2)) };
        if (remote.sha) body.sha = remote.sha;
        const resp = await fetch(`https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${USKLADNENI_DATA_PATH}`, {
          method: 'PUT',
          headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (resp.status === 409 || resp.status === 422) continue; // nekdo zapsal mezitim — znovu nacist a sloucit
        if (!resp.ok) { uskladneniSyncStav = `chyba GitHub ${resp.status}`; break; }
      }

      // Lokalne ulozit vysledek slouceni (vcetne zaznamu z jineho zarizeni / importu).
      // Znovu nacist — mezitim mohl pribyt zaznam; zalohovane jsou jen verze, ktere odesly.
      const odeslano = new Map(merged.map(m => [uskladneniKlic(m), m.zmeneno || '']));
      await uskladneniZamek(async () => {
        const now = uskladneniSluc(await uskladneniNacti(), merged);
        for (const r of now) r._sync = odeslano.get(uskladneniKlic(r)) === (r.zmeneno || '');
        await db.setKV(USKLADNENI_KV, now);
      });
      ok = true;
      uskladneniSyncStav = `zalohovano ${new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}`;
    }
  } catch(e) {
    console.warn('Synchronizace uskladneni selhala:', e);
    uskladneniSyncStav = 'ceka na sit';
  } finally {
    _uskSyncBezi = false;
    if (_uskSyncZnovu) { _uskSyncZnovu = false; setTimeout(uskladneniSync, 1000); }
  }
  return ok;
}

// --- UI: volba Prijem / Vydej -------------------------------------------------
async function showUskladneniVolba(wiz) {
  const list = await uskladneniNacti();
  const pocet = list.filter(r => r.stav === 'ulozeno').length;
  wizardBackStack = [];
  wizardTileSelect(wiz.name.replace(/\\n/g, ' '), 'Příjem nebo výdej uskladněných kol / pneu', [
    { label: 'PŘÍJEM', value: 'prijem', icon: iconChar('uskladneni'), color: '#27ae60', sublabel: 'naskladnit sadu' },
    { label: 'VÝDEJ', value: 'vydej', icon: iconChar('uskladneni'), color: '#e67e22', sublabel: `uloženo: ${pocet}` },
  ], true, (val) => {
    wizardBackStack = [];
    if (val === 'prijem') runCustomWizard(wiz, null, { prijem: true });
    else showUskladneniSeznam(wiz);
  });
}

// --- UI: seznam ulozenych sad -------------------------------------------------
async function showUskladneniSeznam(wiz) {
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:10px;">VÝDEJ – USKLADNĚNÉ PNEU</h2>
    <div style="display:flex;gap:10px;align-items:center;justify-content:center;margin-bottom:10px;flex-wrap:wrap;">
      <input type="text" id="usk-filter" placeholder="Hledat SPZ, jméno, telefon, číslo..." style="padding:10px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:16px;width:360px;max-width:100%;">
      <button class="btn btn-red usk-close" style="padding:10px 18px;font-size:14px;">ZAVRIT</button>
    </div>
    <div id="usk-info" style="text-align:center;font-size:12px;color:var(--text-muted);margin-bottom:8px;"></div>
    <div id="usk-list" style="max-height:60vh;overflow-y:auto;"></div>
  `;
  const { overlay } = openModal(div, 'admin-modal');
  div.querySelector('.usk-close').onclick = () => overlay.remove();

  let all = await uskladneniNacti();
  const filterInput = div.querySelector('#usk-filter');

  function renderList() {
    const listDiv = div.querySelector('#usk-list');
    const q = normText(filterInput.value);
    const qCompact = q.replace(/\s+/g, '');
    const ulozene = all.filter(r => r.stav === 'ulozeno');
    const filtered = ulozene.filter(r => {
      if (!q) return true;
      const text = normText([r.cislo, r.spz, r.jmeno, r.telefon].join(' '));
      return text.includes(q) || text.replace(/\s+/g, '').includes(qCompact);
    });
    let tokenBtn = '';
    if (!GITHUB_TOKEN && !IS_LOCAL_TEST) tokenBtn = ' <button class="btn btn-blue usk-token" style="font-size:11px;padding:3px 8px;margin-left:6px;">Nastavit token</button>';
    div.querySelector('#usk-info').innerHTML = `Uloženo: ${ulozene.length}${q ? ` · nalezeno: ${filtered.length}` : ''} · záloha evidence: ${escHtml(uskladneniSyncStav || '...')}${tokenBtn}`;
    const tb = div.querySelector('.usk-token');
    if (tb) tb.onclick = async () => {
      const t = prompt('Zadej GitHub token (ulozi se do prohlizece, zadavas jen jednou):');
      if (!t) return;
      GITHUB_TOKEN = t.trim();
      localStorage.setItem('github_token', GITHUB_TOKEN);
    setTimeout(backupPendingOrders, 0); // dohnat zakazky porizene bez tokenu
      await obnovit();
    };

    listDiv.innerHTML = '';
    if (!filtered.length) {
      listDiv.innerHTML = `<p style="text-align:center;color:var(--text-muted);padding:20px;">${ulozene.length ? 'Nic nenalezeno' : 'Zadne uskladnene sady'}</p>`;
      return;
    }
    for (const r of filtered) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:14px;padding:10px 14px;margin-bottom:6px;background:#16213e;border-radius:8px;cursor:pointer;';
      const typ = [r.alu ? 'Alu' : '', r.plech ? 'Plech' : '', r.gumy ? 'Gumy' : ''].filter(Boolean).join(', ');
      row.innerHTML = `
        <div style="font-size:20px;font-weight:700;min-width:100px;">${escHtml(r.cislo)}</div>
        <div style="flex:1;min-width:0;">
          <div style="font-weight:700;font-size:15px;"><span style="color:var(--accent-yellow);">${escHtml(r.spz || '?')}</span> &nbsp;${escHtml(r.jmeno)} <span style="color:var(--text-muted);font-weight:400;font-size:13px;">${escHtml(r.telefon)}</span></div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${escHtml(r.vyrobce_rozmer)}${r.pocet_kusu ? ` · ${escHtml(r.pocet_kusu)} ks` : ''}${typ ? ` · ${escHtml(typ)}` : ''}${r.velikost ? ` · ${escHtml(r.velikost)}` : ''}</div>
        </div>
        <div style="text-align:right;font-size:12px;color:var(--text-muted);white-space:nowrap;">prijato<br>${escHtml(String(r.datum_prijmu || '').split(' ')[0])}</div>
      `;
      row.onclick = () => showUskladneniDetail(wiz, r, overlay);
      listDiv.appendChild(row);
    }
  }

  async function obnovit() {
    renderList();
    const ok = await uskladneniSync();
    if (ok && document.body.contains(overlay)) { all = await uskladneniNacti(); }
    if (document.body.contains(overlay)) renderList();
  }

  filterInput.oninput = renderList;
  obnovit();
}

// --- UI: detail zaznamu + tlacitko Vydej -------------------------------------
function showUskladneniDetail(wiz, r, listOverlay) {
  const radek = (k, v) => `<div style="color:var(--text-muted);">${k}</div><div style="font-weight:700;">${escHtml(v) || '—'}</div>`;
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:4px;">Uskladnění č. ${escHtml(r.cislo)}</h2>
    <div style="text-align:center;font-size:13px;color:var(--text-muted);margin-bottom:14px;">${r.zdroj === 'import' ? 'nacteno z puvodniho protokolu' : 'prijato na tabletu'}${r.znovu_uskladneno ? ' · znovu uskladneno po vydeji' : ''}</div>
    <div style="display:grid;grid-template-columns:auto 1fr;gap:8px 18px;max-width:560px;margin:0 auto 18px;font-size:16px;">
      ${radek('Jméno a příjmení', r.jmeno)}
      ${radek('Telefon', r.telefon)}
      ${radek('SPZ', r.spz)}
      ${radek('Výrobce a rozměr', r.vyrobce_rozmer)}
      ${radek('Počet kusů', r.pocet_kusu)}
      ${radek('Alu / Plech / Gumy', [r.alu ? 'Alu' : '', r.plech ? 'Plech' : '', r.gumy ? 'Gumy' : ''].filter(Boolean).join(', '))}
      ${radek('Velikost / cena', `${r.velikost || ''}${r.cena ? ` · ${r.cena} Kč` : ''}`)}
      ${radek('Datum příjmu', r.datum_prijmu)}
      ${r.pozn ? radek('Poznámka', r.pozn) : ''}
    </div>
    <div style="display:flex;gap:12px;justify-content:center;">
      <button class="btn btn-green usk-vydat" style="padding:14px 46px;font-size:18px;">VÝDEJ</button>
      <button class="btn btn-blue usk-back" style="padding:14px 24px;font-size:15px;">ZPĚT</button>
    </div>
  `;
  const { overlay } = openModal(div, 'admin-modal');
  div.querySelector('.usk-back').onclick = () => overlay.remove();
  div.querySelector('.usk-vydat').onclick = async () => {
    // Overit aktualni stav (mohl se mezitim zmenit synchronizaci)
    const akt = (await uskladneniNacti()).find(x => uskladneniKlic(x) === uskladneniKlic(r));
    if (!akt || akt.stav !== 'ulozeno') {
      alert('Tato sada uz je vydana.');
      overlay.remove();
      return;
    }
    overlay.remove();
    if (listOverlay) listOverlay.remove();
    showSignaturePad((sigDataUrl) => uskladneniProvedVydej(wiz, akt, sigDataUrl));
  };
}

async function uskladneniProvedVydej(wiz, rec, sigDataUrl) {
  const datumVydani = nowStr();
  const doc = generateVydejPDF(rec, sigDataUrl, datumVydani);
  const filename = `vydani_${rec.cislo}_${uskladneniRazitko(datumVydani)}.pdf`;
  const vydany = { ...rec, stav: 'vydano', datum_vydani: datumVydani, protokol_vydej: filename };
  try {
    await uskladneniUpsert(vydany);
  } catch(e) {
    console.warn('Evidence uskladneni — vydej se nepodarilo zapsat:', e);
    alert('Pozor: vydej se nepodarilo zapsat do evidence. Protokol o vydani je ulozen.');
  }
  showProtocol(doc, rec.cislo, {
    filename,
    title: `Protokol o vydání ${rec.cislo}`,
    closeLabel: 'POKRAČOVAT',
    onClose: () => showUskladneniOtazkaNove(wiz, vydany),
  });
}

// Posledni krok vydeje: uskladni klient nove pneu? Ano = prijem pod stejnym cislem
function showUskladneniOtazkaNove(wiz, rec) {
  wizardBackStack = [];
  wizardTileSelect('Uskladní klient nové pneu?', `${escHtml(rec.jmeno)} · ${escHtml(rec.spz)} · č. ${escHtml(rec.cislo)}`, [
    { label: 'ANO', value: 'ano', color: '#27ae60', sublabel: `příjem pod č. ${rec.cislo}` },
    { label: 'NE', value: 'ne', color: '#e74c3c', sublabel: 'konec' },
  ], true, (val) => {
    wizardBackStack = [];
    if (val === 'ano') {
      runCustomWizard(wiz, null, { prijem: true, evidCislo: rec.cislo, prefill: uskladneniPrefill(wiz, rec) });
    }
  });
}

// Protokol o vydani — stejny styl jako predavaci protokol, stejne evidencni cislo
function generateVydejPDF(rec, signatureDataUrl, datumVydani) {
  const s = settings;
  const doc = createPDF();

  doc.setFont(undefined, 'bold');
  doc.setFontSize(36);
  doc.text(String(rec.cislo), 196, 22, { align: 'right' });

  doc.setFont(undefined, 'bold');
  doc.setFontSize(18);
  doc.text('PROTOKOL O VYDÁNÍ', 14, 20);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(11);
  doc.text('Uskladnění kol / pneu', 14, 28);
  doc.setFontSize(10);
  doc.text(`Datum výdeje: ${datumVydani}`, 14, 36);
  doc.text(`Datum příjmu: ${String(rec.datum_prijmu || '').split(' ')[0]}`, 14, 42);

  let y = 54;
  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Provozovatel:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  doc.text(s.firma || '', 14, y); y += 6;
  doc.text(`ICO: ${s.ico || ''}  DIC: ${s.dic || ''}`, 14, y); y += 6;
  doc.text(s.adresa || '', 14, y); y += 6;
  doc.text(`Tel: ${s.telefon || ''}  Email: ${s.email || ''}`, 14, y); y += 12;

  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Zákazník:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  doc.text(`Jméno a příjmení: ${rec.jmeno || ''}`, 14, y); y += 6;
  doc.text(`Telefon: ${rec.telefon || ''}`, 14, y); y += 6;
  doc.text(`SPZ: ${rec.spz || ''}`, 14, y); y += 12;

  doc.setFont(undefined, 'bold');
  doc.setFontSize(11);
  doc.text('Vydaný předmět uskladnění:', 14, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  doc.text(`Počet kusů: ${rec.pocet_kusu || ''}`, 14, y); y += 6;
  doc.text(`Alu: ${rec.alu ? 'Ano' : 'Ne'}`, 14, y); y += 6;
  doc.text(`Plech: ${rec.plech ? 'Ano' : 'Ne'}`, 14, y); y += 6;
  doc.text(`Gumy: ${rec.gumy ? 'Ano' : 'Ne'}`, 14, y); y += 6;
  doc.text(`Výrobce a rozměr: ${rec.vyrobce_rozmer || ''}`, 14, y); y += 6;
  if (rec.velikost) { doc.text(`Velikost: ${rec.velikost}`, 14, y); y += 6; }
  y += 8;

  doc.text('Zákazník svým podpisem potvrzuje převzetí výše uvedených kol / pneumatik.', 14, y);
  y += 16;

  // Podpisy — zakaznik prebira, servis predava
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  doc.text('Přebírající (zákazník):', 14, y);
  doc.text('Předávající (servis):', 110, y);
  y += 4;
  if (signatureDataUrl) {
    try { doc.addImage(signatureDataUrl, 'PNG', 14, y, 70, 28); } catch(e) {}
  }
  y += 30;
  doc.line(14, y, 85, y);
  doc.line(110, y, 196, y);
  y += 5;
  doc.setFontSize(9);
  doc.text('Podpis', 45, y, { align: 'center' });
  doc.text('Podpis', 150, y, { align: 'center' });

  doc.setFont(undefined, 'italic');
  doc.setFontSize(8);
  doc.text(`${s.firma || ''} | ${s.adresa || ''} | Tel: ${s.telefon || ''}`, 105, 285, { align: 'center' });

  return doc;
}

function getTotal() {
  let t = 0;
  for (const [idx, qty] of Object.entries(cart)) {
    t += services[idx].price * qty;
  }
  for (const item of customItems) {
    if (!item._percent) t += item.price * item.qty;
  }
  // Procentualni slevy aplikovat na mezisoučet
  for (const item of customItems) {
    if (item._percent) t += Math.round(t * item.price / 100);
  }
  return Math.max(0, t);
}

function iconChar(key) {
  if (!key) return BUILTIN_SVG_ICONS.default;
  if (BUILTIN_SVG_ICONS[key]) return BUILTIN_SVG_ICONS[key];
  if (customSvgIcons[key]) return customSvgIcons[key].svg;
  return BUILTIN_SVG_ICONS.default;
}

function showIconPicker(currentIcon, callback) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:99999;display:flex;align-items:center;justify-content:center;';

  const modal = document.createElement('div');
  modal.style.cssText = 'background:#1a1a2e;border-radius:12px;padding:20px;width:90%;max-width:640px;max-height:80vh;display:flex;flex-direction:column;gap:12px;';

  const head = document.createElement('div');
  head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;flex-shrink:0;';
  head.innerHTML = `<h3 style="margin:0;color:#fff;">Vybrat ikonu</h3>
    <div style="display:flex;gap:8px;align-items:center;">
      <label class="btn btn-blue" style="cursor:pointer;font-size:13px;padding:6px 12px;">
        + Nahrát SVG <input type="file" accept=".svg,image/svg+xml" id="icon-upload-input" style="display:none;">
      </label>
      <button class="btn" style="background:#555;" id="icon-picker-close">✕</button>
    </div>`;
  modal.appendChild(head);

  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(72px,1fr));gap:8px;overflow-y:auto;';

  function buildGrid() {
    grid.innerHTML = '';
    const allIcons = [
      ...Object.entries(BUILTIN_SVG_ICONS).map(([k, svg]) => ({ key: k, svg, name: k })),
      ...Object.entries(customSvgIcons).map(([k, v]) => ({ key: k, svg: v.svg, name: v.name })),
    ];
    for (const { key, svg, name } of allIcons) {
      const isCustom = key.startsWith('custom:');
      const selected = key === currentIcon;
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:relative;';
      const btn = document.createElement('div');
      btn.style.cssText = `background:${selected ? '#2196F3' : '#16213e'};border:2px solid ${selected ? '#fff' : 'transparent'};border-radius:8px;padding:8px 4px;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:4px;`;
      btn.innerHTML = `<span style="font-size:32px;line-height:1;display:flex;align-items:center;justify-content:center;color:#fff;">${svg}</span><span style="font-size:9px;color:#aaa;text-align:center;word-break:break-all;max-width:64px;">${name}</span>`;
      btn.onclick = () => { callback(key); document.body.removeChild(overlay); };
      wrap.appendChild(btn);
      if (isCustom) {
        const del = document.createElement('button');
        del.textContent = '✕';
        del.style.cssText = 'position:absolute;top:2px;left:2px;background:#e74c3c;color:#fff;border:none;border-radius:4px;font-size:10px;padding:1px 4px;cursor:pointer;z-index:1;';
        del.onclick = async (e) => {
          e.stopPropagation();
          if (!confirm(`Smazat ikonu "${name}"?`)) return;
          delete customSvgIcons[key];
          await db.setKV('customSvgIcons', customSvgIcons);
          buildGrid();
        };
        wrap.appendChild(del);
      }
      grid.appendChild(wrap);
    }
  }
  buildGrid();
  modal.appendChild(grid);

  head.querySelector('#icon-picker-close').onclick = () => document.body.removeChild(overlay);
  head.querySelector('#icon-upload-input').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    let svg = await file.text();
    // Odstranit XML deklarace a DOCTYPE ktere blokuji inline rendering
    svg = svg.replace(/<\?xml[^?]*\?>/gi, '').replace(/<!DOCTYPE[^>]*>/gi, '').trim();
    // Normalizace: nahradit pevnou width/height za 1em, zachovat nebo vytvorit viewBox
    svg = svg.replace(/<svg([^>]*)>/i, (match, attrs) => {
      const vbMatch = attrs.match(/viewBox\s*=\s*["']([^"']+)["']/i);
      const wMatch  = attrs.match(/\bwidth\s*=\s*["']([0-9.]+)["']/i);
      const hMatch  = attrs.match(/\bheight\s*=\s*["']([0-9.]+)["']/i);
      let viewBox = '';
      if (vbMatch) {
        viewBox = ` viewBox="${vbMatch[1]}"`;
      } else if (wMatch && hMatch) {
        viewBox = ` viewBox="0 0 ${wMatch[1]} ${hMatch[1]}"`;
      }
      let cleaned = attrs
        .replace(/\s*width\s*=\s*["'][^"']*["']/gi, '')
        .replace(/\s*height\s*=\s*["'][^"']*["']/gi, '')
        .replace(/\s*viewBox\s*=\s*["'][^"']*["']/gi, '');
      return `<svg width="1em" height="1em"${viewBox}${cleaned}>`;
    });
    // Nahradit cerne a tmave barvy za currentColor
    svg = svg.replace(/fill\s*=\s*["'](#000(000)?|black|#1[0-9a-f]{5}|#0[0-9a-f]{5})["']/gi, 'fill="currentColor"');
    svg = svg.replace(/stroke\s*=\s*["'](#000(000)?|black)["']/gi, 'stroke="currentColor"');
    svg = svg.replace(/fill\s*:\s*(#000(000)?|black)\s*;?/gi, 'fill:currentColor;');
    svg = svg.replace(/stroke\s*:\s*(#000(000)?|black)\s*;?/gi, 'stroke:currentColor;');
    // Pokud SVG neobsahuje zadne barvy, pridat fill:currentColor
    if (!svg.includes('currentColor') && !svg.includes('fill=') && !svg.includes('stroke=')) {
      svg = svg.replace(/<svg/, '<svg style="fill:currentColor"');
    }
    const name = file.name.replace(/\.svg$/i, '');
    const key = 'custom:' + name.replace(/[^a-zA-Z0-9_-]/g, '_');
    customSvgIcons[key] = { name, svg };
    await db.setKV('customSvgIcons', customSvgIcons);
    currentIcon = key;
    buildGrid();
  };
  overlay.onclick = (e) => { if (e.target === overlay) document.body.removeChild(overlay); };
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
}

// ---------------------------------------------------------------------------
// SPAYD QR
// ---------------------------------------------------------------------------
function generateSpayd(iban, amount, currency, message, vs, firma = settings) {
  const cleanIban = iban.replace(/\s/g, '');
  const bic = (firma.banka_bic || '').replace(/\s/g, '');
  const parts = ['SPD*1.0'];
  parts.push(`ACC:${cleanIban}${bic ? '+' + bic : ''}`);
  parts.push(`AM:${amount.toFixed(2)}`);
  parts.push(`CC:${currency}`);
  if (vs) parts.push(`X-VS:${vs}`);
  if (message) parts.push(`MSG:${message.substring(0,60)}`);
  return parts.join('*') + '*';
}

// ---------------------------------------------------------------------------
// Pripnute polozky (hvezdicky)
// ---------------------------------------------------------------------------
function isPinned(source, name) {
  return pinnedItems.some(p => p.source === source && p.name === name);
}

async function togglePin(source, name, price, icon, color, treePath, percent) {
  const idx = pinnedItems.findIndex(p => p.source === source && p.name === name);
  if (idx >= 0) {
    pinnedItems.splice(idx, 1);
  } else {
    const pin = { name, price, icon: icon || '', color: color || '#607D8B', source };
    if (treePath) pin.treePath = treePath;
    if (percent) pin.percent = true;
    pinnedItems.push(pin);
  }
  await db.setKV('pinnedItems', pinnedItems);
  renderTiles();
}

// Pripnuti dlouhym podrzenim dlazdice (17. 10. 2026) — hvezdicka uz jen ukazuje stav.
// Volat az po nastaveni tile.onclick: kratky klik zustava, po dlouhem se klik spolkne.
function naDlouhyStisk(tile, akce) {
  let timer = null, sx = 0, sy = 0;
  const zrus = () => { clearTimeout(timer); timer = null; };
  tile.addEventListener('pointerdown', e => {
    sx = e.clientX; sy = e.clientY;
    zrus();
    timer = setTimeout(() => {
      timer = null;
      tile._dlouhyStisk = true;
      tile.style.transform = '';
      if (navigator.vibrate) navigator.vibrate(40);
      akce();
    }, 600);
  });
  tile.addEventListener('pointermove', e => {
    if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) zrus();
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(t => tile.addEventListener(t, zrus));
  tile.addEventListener('contextmenu', e => e.preventDefault());
  const puvodni = tile.onclick;
  tile.onclick = e => {
    if (tile._dlouhyStisk) { tile._dlouhyStisk = false; return; }
    if (puvodni) puvodni.call(tile, e);
  };
}

function hlaseniPinu(text) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText = 'position:fixed;left:50%;bottom:40px;transform:translateX(-50%);background:#333;color:#fff;' +
    'padding:12px 22px;border-radius:24px;font-size:18px;font-weight:700;z-index:99999;box-shadow:0 4px 12px rgba(0,0,0,.4);';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 1600);
}

function starHtmlPin(pinned) {
  // Jen ukazatel: pripnute = hvezdicka, nepripnute nic
  return pinned ? '<div class="pin-star" style="position:absolute;top:4px;right:6px;font-size:16px;z-index:10;pointer-events:none;">⭐</div>' : '';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderTiles() {
  const area = document.getElementById('tiles-area');
  area.innerHTML = '';

  // Pripravit data vsech dlazdic
  const allTiles = [];

  services.forEach((svc, idx) => {
    let priceText;
    const svcType = svc.type || '';
    if (svcType === 'wizard_komplet') {
      const allP = Object.values(pricing.komplet || {}).flatMap(d => Object.values(d));
      priceText = `od ${Math.min(...allP)} Kc`;
    } else if (svcType === 'wizard_sada') {
      const allP = Object.values(pricing.sada || {}).flatMap(d => Object.values(d));
      priceText = `od ${Math.min(...allP)} Kc`;
    } else if (svcType === 'wizard_defekt') {
      const allP = Object.values(pricing.defekt || {});
      priceText = `od ${Math.min(...allP)} Kc`;
    } else if (svcType === 'wizard_dilci') {
      const dilci = pricing.dilci || {};
      let allP = [];
      for (const d of Object.values(dilci.rozmerove || {})) allP.push(...Object.values(d));
      for (const items of Object.values(dilci.pevne || {})) {
        for (const it of items) if (it.price > 0) allP.push(it.price);
      }
      priceText = allP.length ? `od ${Math.min(...allP)} Kc` : '';
    } else {
      priceText = `${svc.price} Kc`;
    }
    allTiles.push({ name: svc.name, icon: iconChar(svc.icon), color: svc.color || TILE_COLORS[idx % TILE_COLORS.length], priceText, onclick: () => addToCart(idx),
      _matchQuery: q => svc.name.toLowerCase().includes(q) });
  });

  customWizards.forEach((wiz, wIdx) => {
    let priceText = '';
    if (wiz.priceLabel) {
      priceText = wiz.priceLabel;
    } else {
      const allPriceData = collectTreePrices(wiz.tree);
      const kcOnly = allPriceData.filter(p => !p.percent);
      const pctOnly = allPriceData.filter(p => p.percent);
      if (kcOnly.length) {
        const mn = Math.min(...kcOnly.map(p => p.price));
        const mx = Math.max(...kcOnly.map(p => p.price));
        priceText = mn === mx ? `${mn} Kc` : `od ${mn} Kc`;
      }
      if (pctOnly.length) {
        const mn = Math.min(...pctOnly.map(p => p.price));
        const mx = Math.max(...pctOnly.map(p => p.price));
        const pctText = mn === mx ? `${mn}%` : `${mn}-${mx}%`;
        priceText = priceText ? `${priceText} / ${pctText}` : pctText;
      }
    }
    allTiles.push({ name: wiz.name, icon: iconChar(wiz.icon), color: wiz.color || '#607D8B', priceText, fontSize: wiz.fontSize, onclick: () => runCustomWizard(wiz),
      _matchQuery: q => wiz.name.toLowerCase().includes(q) || treeContains(wiz.tree, q) });
  });

  // Pripnute polozky z wizardu
  pinnedItems.forEach(pin => {
    // Dynamicky dohledat aktualni ikonu z wizardu (pin mohl byt ulozeny pred nastavenim ikony)
    let resolvedIcon = pin.icon;
    if (pin.source && pin.source.startsWith('custom:') && pin.treePath) {
      const wizName = pin.source.replace('custom:', '');
      const wiz = customWizards.find(w => w.name === wizName);
      if (wiz) {
        const node = findNodeByPath(wiz.tree, pin.treePath);
        if (node && node.icon) resolvedIcon = node.icon;
        else if (!resolvedIcon && wiz.icon) resolvedIcon = wiz.icon;
      }
    }
    allTiles.push({
      name: pin.name,
      icon: iconChar(resolvedIcon || 'default'),
      color: pin.color || '#607D8B',
      priceText: pin.price ? `${pin.price}${pin.percent ? '%' : ' Kc'}` : '',
      pinned: true,
      pinSource: pin.source,
      _matchQuery: q => pin.name.toLowerCase().includes(q) || (pin.source || '').toLowerCase().includes(q),
      onclick: () => {
        // Otevrit wizard od pripnuteho mista
        if (pin.treePath && pin.source.startsWith('custom:')) {
          const wizName = pin.source.replace('custom:', '');
          const wiz = customWizards.find(w => w.name === wizName);
          if (wiz) { runCustomWizard(wiz, pin.treePath); return; }
        }
        customItems.push({ name: pin.name, price: pin.price, qty: 1, detail: pin.source });
        renderCart();
      }
    });
  });

  // Filtrovat podle hledani
  const searchInput = document.getElementById('tile-search');
  const query = (searchInput ? searchInput.value : '').toLowerCase().trim();
  const filtered = query ? allTiles.filter(t => t._matchQuery(query)) : allTiles;

  // Canvas pro presne mereni textu
  const _canvas = document.createElement('canvas');
  const _ctx = _canvas.getContext('2d');
  function measureTextWidth(text, fontSize) {
    _ctx.font = `700 ${fontSize}px 'Segoe UI', system-ui, sans-serif`;
    return _ctx.measureText(text).width;
  }

  // Sirka textu v dlazdici — zmerime az po prvnim renderu, do te doby pouzijeme odhad
  const tileW = area.clientWidth > 0 ? (area.clientWidth / Math.max(1, Math.floor(area.clientWidth / 160))) - 20 : 120;

  for (const t of filtered) {
    let nameFontSize;
    if (t.fontSize) {
      nameFontSize = t.fontSize;
    } else {
      // Rozdelit na explicitni radky (\n) a slova
      const lines = t.name.split('\\n');
      const numLines = lines.length;
      // Nejdelsi radek nebo nejdelsi slovo
      const longestLine = lines.reduce((a, b) => a.length > b.length ? a : b, '');
      const longestWord = longestLine.split(/\s+/).reduce((a, b) => a.length > b.length ? a : b, longestLine);
      nameFontSize = 14;
      // Zmensovat dokud se nejdelsi slovo vejde na sirku dlazdice
      while (nameFontSize > 7 && measureTextWidth(longestWord, nameFontSize) > tileW) {
        nameFontSize -= 0.5;
      }
      // Zmensovat pokud je prilis mnoho radku (odhadnuta vyska dlazdice ~130px, ikona ~30px, cena ~15px)
      const availH = 130 - 30 - 15;
      while (nameFontSize > 7 && (nameFontSize * 1.3 * numLines) > availH) {
        nameFontSize -= 0.5;
      }
      nameFontSize = Math.floor(nameFontSize);
    }
    let priceFontSize = Math.max(9, Math.floor(nameFontSize * 0.9));

    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.style.background = t.color;
    tile.innerHTML = `
      ${t.pinned ? '<div class="pin-badge" style="position:absolute;top:4px;right:6px;font-size:12px;z-index:10;pointer-events:none;">⭐</div>' : ''}
      <div class="tile-icon">${t.icon}</div>
      <div class="tile-name" style="font-size:${nameFontSize}px;">${t.name.replace(/\\n/g, '<br>')}</div>
      <div class="tile-price" style="font-size:${priceFontSize}px;">${t.priceText}</div>
    `;
    tile.onclick = t.onclick;
    if (t.pinned) {
      tile.style.position = 'relative';
      // Dlouhe podrzeni pripnute dlazdice = odepnout z hlavni strany
      naDlouhyStisk(tile, () => {
        togglePin(t.pinSource, t.name, 0, '', '');
        hlaseniPinu('Odepnuto z hlavní strany');
      });
    }
    area.appendChild(tile);
  }

}

function findNodeByPath(tree, treePath) {
  if (!treePath || treePath.length === 0) return null;
  let node = tree;
  for (const label of treePath) {
    if (!node.children) return null;
    node = node.children.find(c => c.label === label);
    if (!node) return null;
  }
  return node;
}

function collectTreePrices(node) {
  const prices = [];
  if (!node) return prices;
  if (node.price && node.price > 0) prices.push({ price: node.price, percent: !!node.percent });
  if (node.children) {
    for (const child of node.children) prices.push(...collectTreePrices(child));
  }
  return prices;
}

// Prohledat strom wizardu - vraci true pokud nektery uzel obsahuje hledany text
function treeContains(node, query) {
  if (!node) return false;
  if ((node.label || '').toLowerCase().includes(query)) return true;
  if (node.children) {
    for (const c of node.children) {
      if (treeContains(c, query)) return true;
    }
  }
  return false;
}

function renderCart() {
  const list = document.getElementById('cart-list');
  list.innerHTML = '';
  let subtotal = 0;

  // Bezne polozky (ne procentualni)
  customItems.forEach((item, i) => {
    if (item._percent) return;
    const lineTotal = item.price * item.qty;
    subtotal += lineTotal;
    const div = document.createElement('div');
    div.className = 'cart-item';
    div.innerHTML = `<span class="cart-item-name">${item.name.replace(/\\n/g, ' ')}</span><span class="cart-item-price">${lineTotal} Kc</span>`;
    div.onclick = () => { customItems.splice(i, 1); renderCart(); };
    list.appendChild(div);
  });

  for (const [idx, qty] of Object.entries(cart)) {
    const svc = services[idx];
    const lineTotal = svc.price * qty;
    subtotal += lineTotal;
    const div = document.createElement('div');
    div.className = 'cart-item';
    div.innerHTML = `<span class="cart-item-name">${svc.name.replace(/\\n/g, ' ')} x${qty}</span><span class="cart-item-price">${lineTotal} Kc</span>`;
    div.onclick = () => {
      if (cart[idx] > 1) cart[idx]--;
      else delete cart[idx];
      renderCart();
    };
    list.appendChild(div);
  }

  // Procentualni slevy na konci
  let total = subtotal;
  customItems.forEach((item, i) => {
    if (!item._percent) return;
    const discount = Math.round(subtotal * item.price / 100);
    total += discount;
    const div = document.createElement('div');
    div.className = 'cart-item';
    div.style.color = '#e74c3c';
    div.innerHTML = `<span class="cart-item-name">${item.name.replace(/\\n/g, ' ')} (${item.price}%)</span><span class="cart-item-price">${discount} Kc</span>`;
    div.onclick = () => { customItems.splice(i, 1); renderCart(); };
    list.appendChild(div);
  });

  total = Math.max(0, total);
  document.getElementById('btn-finish').innerHTML = `<div style="font-size:28px;">${total} Kc</div><div>DOKONCIT A PLATIT</div>`;
}

// ---------------------------------------------------------------------------
function showDiscountDialog() {
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:16px;">Zadat slevu</h2>
    <div style="display:flex;gap:10px;justify-content:center;margin-bottom:16px;">
      <button class="btn disc-type-btn" data-type="czk" style="background:#e67e22;font-size:16px;padding:12px 24px;">Kč</button>
      <button class="btn disc-type-btn" data-type="pct" style="background:#555;font-size:16px;padding:12px 24px;">%</button>
    </div>
    <div style="display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:16px;">
      <input type="number" id="disc-value" min="0" placeholder="0" style="font-size:28px;font-weight:700;text-align:center;width:140px;padding:10px;border-radius:8px;border:2px solid #555;background:#16213e;color:#fff;">
      <span id="disc-unit" style="font-size:22px;font-weight:700;">Kč</span>
    </div>
    <div style="margin-bottom:16px;">
      <input type="text" id="disc-reason" placeholder="Důvod slevy (nepovinné)" style="width:100%;font-size:15px;padding:10px;border-radius:8px;border:2px solid #555;background:#16213e;color:#fff;">
    </div>
    <div style="display:flex;gap:8px;justify-content:center;">
      <button class="btn" style="background:#555;padding:12px 24px;" id="disc-cancel">Zrušit</button>
      <button class="btn btn-green" style="padding:12px 32px;font-size:16px;" id="disc-ok">Přidat slevu</button>
    </div>
  `;
  const { overlay } = openModal(div);

  let discType = 'czk';
  const btns = div.querySelectorAll('.disc-type-btn');
  btns.forEach(b => b.onclick = () => {
    discType = b.dataset.type;
    btns.forEach(x => x.style.background = '#555');
    b.style.background = '#e67e22';
    div.querySelector('#disc-unit').textContent = discType === 'pct' ? '%' : 'Kč';
  });

  div.querySelector('#disc-cancel').onclick = () => overlay.remove();
  div.querySelector('#disc-ok').onclick = () => {
    const val = parseFloat(div.querySelector('#disc-value').value);
    if (!val || val <= 0) { alert('Zadejte hodnotu slevy.'); return; }
    const reason = div.querySelector('#disc-reason').value.trim();
    const label = reason ? `Sleva - ${reason}` : (discType === 'pct' ? `Sleva ${val}%` : `Sleva ${val} Kč`);
    if (discType === 'pct') {
      customItems.push({ name: label, price: -val, qty: 1, _percent: true });
    } else {
      customItems.push({ name: label, price: -val, qty: 1 });
    }
    renderCart();
    overlay.remove();
  };

  div.querySelector('#disc-value').focus();
}

// ---------------------------------------------------------------------------
// Kosik akce
// ---------------------------------------------------------------------------
function addToCart(idx) {
  const svc = services[idx];
  const svcType = svc.type || '';

  if (svcType === 'wizard_komplet') { showTireWizard('komplet'); return; }
  if (svcType === 'wizard_sada')    { showTireWizard('sada'); return; }
  if (svcType === 'wizard_defekt')  { showDefektWizard(); return; }
  if (svcType === 'wizard_dilci')   { showDilciWizard(); return; }

  cart[idx] = (cart[idx] || 0) + 1;
  renderCart();
}

function showCustomItemDialog() {
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:16px;">Rucni polozka</h2>
    <div style="max-width:350px;margin:0 auto;">
      <div style="margin-bottom:12px;">
        <label style="display:block;font-size:13px;color:var(--text-muted);margin-bottom:4px;">Nazev sluzby:</label>
        <input type="text" id="ci-name" placeholder="napr. Oprava svetla"
          style="width:100%;padding:10px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:16px;">
      </div>
      <div style="margin-bottom:16px;">
        <label style="display:block;font-size:13px;color:var(--text-muted);margin-bottom:4px;">Cena (Kc):</label>
        <div style="display:flex;gap:8px;align-items:center;">
          <input type="number" id="ci-price" placeholder="0"
            style="flex:1;padding:10px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:16px;">
          <button id="ci-minus" style="padding:10px 16px;border-radius:6px;background:#e74c3c;color:#fff;border:none;font-size:20px;font-weight:700;cursor:pointer;flex-shrink:0;">−</button>
        </div>
      </div>
      <div style="display:flex;gap:10px;justify-content:center;">
        <button class="btn btn-green ci-ok" style="padding:12px 30px;font-size:15px;">PRIDAT</button>
        <button class="btn btn-red ci-cancel" style="padding:12px 20px;font-size:15px;">ZRUSIT</button>
      </div>
    </div>
  `;
  const { overlay } = openModal(div);
  div.querySelector('#ci-minus').onclick = () => {
    const inp = div.querySelector('#ci-price');
    const val = parseFloat(inp.value) || 0;
    inp.value = val === 0 ? '-' : (val > 0 ? -val : Math.abs(val));
    inp.focus();
  };
  div.querySelector('.ci-cancel').onclick = () => overlay.remove();
  div.querySelector('.ci-ok').onclick = () => {
    const name = div.querySelector('#ci-name').value.trim();
    const price = parseInt(div.querySelector('#ci-price').value) || 0;
    if (!name) { alert('Zadejte nazev sluzby.'); div.querySelector('#ci-name').focus(); return; }
    customItems.push({ name, price, qty: 1, detail: '' });
    renderCart();
    overlay.remove();
  };
  div.querySelector('#ci-name').focus();
}

function clearCart() {
  cart = {};
  customItems = [];
  currentSpz = '';
  photoDataUrl = null;
  // Vycistit formularova data ze vsech wizardu
  customWizards.forEach(w => { delete w._formData; });
  document.getElementById('spz-display').textContent = '';
  document.getElementById('photo-area').innerHTML = '';
  renderCart();
}

// ---------------------------------------------------------------------------
// Modaly
// ---------------------------------------------------------------------------
function openModal(content, extraClass, opts) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const modal = document.createElement('div');
  modal.className = 'modal' + (extraClass ? ' ' + extraClass : '');
  if (typeof content === 'string') modal.innerHTML = content;
  else modal.appendChild(content);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  // Klik na overlay = zavrit (pokud to volajici nezakaze)
  if (!(opts && opts.noOutsideClose)) {
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  }
  return { overlay, modal };
}

function closeModal(overlay) {
  if (overlay) overlay.remove();
}

// ---------------------------------------------------------------------------
// Wizard: Tile selection helper
// ---------------------------------------------------------------------------
function wizardTileSelect(title, subtitle, options, big, callback, pinConfig) {
  // pinConfig: { source: string, getPin: (opt) => { name, price, icon, color } } — pokud je zadano, zobrazuji se hvezdicky
  const container = document.createElement('div');
  container.style.cssText = 'display:flex;flex-direction:column;height:100%;';

  // Header: back vlevo, nazev uprostred, cancel vpravo
  const hasBack = wizardBackStack.length > 0;
  let html = `<div style="width:100%;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;flex-shrink:0;padding:10px 10px 6px;gap:8px;box-sizing:border-box;">
    <div style="justify-self:start;">
      ${hasBack ? '<button class="btn btn-blue wizard-back" style="font-size:14px;padding:10px 20px;">← Zpět</button>' : ''}
    </div>
    <div style="justify-self:center;text-align:center;">
      <div style="font-size:20px;font-weight:700;">${title}</div>
      ${subtitle ? `<div style="font-size:13px;color:var(--text-muted);margin-top:2px;">${subtitle}</div>` : ''}
    </div>
    <div style="justify-self:end;">
      <button class="btn btn-red wizard-cancel" style="font-size:13px;padding:10px 18px;">ZRUSIT</button>
    </div>
  </div>`;
  html += `<div class="wizard-grid-auto" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden;">
    <div class="wizard-tiles-container"></div>
  </div>`;
  container.innerHTML = html;

  const { overlay, modal } = openModal(container);
  modal.style.width = '95vw';
  modal.style.height = '95vh';
  modal.style.maxWidth = '100vw';
  modal.style.maxHeight = '100vh';
  modal.style.display = 'flex';
  modal.style.flexDirection = 'column';
  modal.style.padding = '0';

  container.querySelector('.wizard-cancel').onclick = () => {
    overlay.remove();
    wizardBackStack = [];
  };

  const backBtn = container.querySelector('.wizard-back');
  if (backBtn) {
    backBtn.onclick = () => {
      overlay.remove();
      const goBack = wizardBackStack.pop();
      if (goBack) goBack();
    };
  }

  const gridWrap = container.querySelector('.wizard-tiles-container');

  // Vypocitat optimalni rozlozeni az po renderovani
  requestAnimationFrame(() => {
    const n = options.length;
    const parentWrap = container.querySelector('.wizard-grid-auto');
    const areaW = parentWrap.clientWidth;
    const areaH = parentWrap.clientHeight * 0.75;
    if (!areaW || !areaH) return;

    // Najit nejlepsi pocet sloupcu tak aby se vse veslo
    let bestCols = 1;
    let bestSize = 0;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const gap = 10;
      const maxW = (areaW - gap * (cols + 1)) / cols;
      const maxH = (areaH - gap * (rows + 1)) / rows;
      const size = Math.min(maxW, maxH);
      if (size > bestSize) { bestSize = size; bestCols = cols; }
    }

    const cols = bestCols;
    const rows = Math.ceil(n / cols);
    const gap = 10;
    const tileSize = Math.min(260, Math.floor(Math.min(
      (areaW - gap * (cols + 1)) / cols,
      (areaH - gap * (rows + 1)) / rows
    )));

    // Najit nejdelsi label a sublabel pro urceni fontu
    const hasIcons = options.some(o => !!o.icon);
    const hasSublabels = options.some(o => !!o.sublabel);
    const maxLabelLen = Math.max(...options.map(o => (o.label || '').length));
    const maxSubLen = Math.max(0, ...options.map(o => {
      if (!o.sublabel) return 0;
      return Math.max(...o.sublabel.split('\n').map(l => l.length));
    }));
    const padding = 16;
    const availTextW = tileSize - padding;

    // Vice radku pro label pokud neni ikona ani sublabel
    const maxLabelLines = (hasIcons || hasSublabels) ? 2 : 3;
    let baseLabelSize = hasIcons ? Math.floor(tileSize * 0.13) : Math.floor(tileSize * 0.20);
    while (baseLabelSize > 9 && (maxLabelLen * baseLabelSize * 0.55) > availTextW * maxLabelLines) {
      baseLabelSize--;
    }
    baseLabelSize = Math.max(9, Math.min(baseLabelSize, 26));

    const iconSize = hasIcons ? Math.min(hasSublabels ? 28 : 42, Math.max(14, Math.floor(tileSize * (hasSublabels ? 0.15 : 0.25)))) : 0;
    let subSize = Math.max(8, Math.floor(baseLabelSize * 0.65));
    // Zmensit sublabel pokud se nevejde
    while (subSize > 8 && (maxSubLen * subSize * 0.55) > availTextW) {
      subSize--;
    }

    const grid = document.createElement('div');
    grid.style.cssText = `display:grid; grid-template-columns:repeat(${cols}, ${tileSize}px); grid-template-rows:repeat(${rows}, ${tileSize}px); gap:${gap}px;`;

    for (const opt of options) {
      const tile = document.createElement('div');
      tile.style.cssText = `
        background:${opt.color || '#2196F3'}; border-radius:12px;
        display:flex; flex-direction:column; align-items:center; justify-content:center;
        cursor:pointer; padding:8px; text-align:center; overflow:hidden;
        transition:transform 0.1s; position:relative;
      `;
      const hasIcon = !!opt.icon;

      // Hvezdicka pro pripnuti na hlavni stranu
      let starHtml = '';
      if (pinConfig && opt.pinnable !== false) {
        const pin = pinConfig.getPin(opt);
        starHtml = starHtmlPin(isPinned(pinConfig.source, pin.name));
      }

      tile.innerHTML = `
        ${starHtml}
        ${hasIcon ? `<div style="font-size:${iconSize}px;margin-bottom:4px;line-height:1;">${opt.icon}</div>` : ''}
        <div style="font-size:${baseLabelSize}px;font-weight:700;line-height:1.2;overflow-wrap:anywhere;word-break:normal;">${opt.label}</div>
        ${opt.sublabel ? `<div style="font-size:${subSize}px;color:#e0e0e0;margin-top:4px;font-weight:700;white-space:pre-line;">${opt.sublabel}</div>` : ''}
      `;

      tile.onpointerdown = () => { tile.style.transform = 'scale(0.95)'; };
      tile.onpointerup = () => { tile.style.transform = ''; };
      tile.onpointerleave = () => { tile.style.transform = ''; };
      tile.onclick = () => {
        // Ulozit funkci pro navrat na tento krok
        wizardBackStack.push(() => wizardTileSelect(title, subtitle, options, big, callback, pinConfig));
        overlay.remove();
        callback(opt.value);
        // Pokud callback neotevrel dalsi wizard krok, vymazat stack
        setTimeout(() => {
          if (!document.querySelector('.modal-overlay')) wizardBackStack = [];
        }, 0);
      };
      // Dlouhe podrzeni = pripnout / odepnout z hlavni strany
      if (pinConfig && opt.pinnable !== false) {
        naDlouhyStisk(tile, () => {
          const pin = pinConfig.getPin(opt);
          togglePin(pinConfig.source, pin.name, pin.price, pin.icon, pin.color);
          const nowPinned = isPinned(pinConfig.source, pin.name);
          const old = tile.querySelector('.pin-star');
          if (old) old.remove();
          if (nowPinned) tile.insertAdjacentHTML('afterbegin', starHtmlPin(true));
          hlaseniPinu(nowPinned ? '⭐ Připnuto na hlavní stranu' : 'Odepnuto z hlavní strany');
        });
      }
      grid.appendChild(tile);
    }
    gridWrap.appendChild(grid);
  });

  return overlay;
}

// ---------------------------------------------------------------------------
// Wizard: Kompletni prezuti / Sada za sadu
// ---------------------------------------------------------------------------
function showTireWizard(mode) {
  const cenik = mode === 'komplet' ? pricing.komplet : pricing.sada;
  const state = {};

  function step1() {
    const typColors = ["#2196F3","#4CAF50","#FF9800"];
    const typIcons = ["\u2B24","\u2699","\u26A1"];
    const opts = Object.keys(cenik).map((typName, i) => {
      const sizes = cenik[typName];
      const priceMin = Math.min(...Object.values(sizes));
      const sizeKeys = Object.keys(sizes);
      return {
        label: typName,
        sublabel: `od ${priceMin} Kc\n${sizeKeys[0]}-${sizeKeys[sizeKeys.length-1]}`,
        color: typColors[i % typColors.length],
        icon: typIcons[i % typIcons.length],
        value: typName,
      };
    });
    const title = mode === 'komplet' ? 'KOMPLETNI PREZUTI - TYP DISKU' : 'SADA ZA SADU - TYP DISKU';
    const sub = mode === 'komplet' ? 'Sundani pneu, nasazeni, vyvazeni, ventilek, ocisteni' : 'Vymena kol na vozidle, vyvazeni, ocisteni';
    wizardTileSelect(title, sub, opts, false, v => { state.typ = v; step2(); });
  }

  function step2() {
    const sizes = cenik[state.typ];
    const sizeColors = ["#1abc9c","#3498db","#9b59b6","#e67e22","#e74c3c","#2c3e50","#16a085"];
    const opts = Object.entries(sizes).map(([sz, price], i) => ({
      label: sz, sublabel: `${price} Kc`,
      color: sizeColors[i % sizeColors.length], icon: '', value: sz,
    }));
    wizardTileSelect(`ROZMER KOLA - ${state.typ}`, 'Zvolte rozmer kola', opts, true, v => { state.size = v; step3(); });
  }

  function step3() {
    const opts = [
      { label:'OSOBNI VUZ', sublabel:'Bez priplatku', color:'#27ae60', icon:'\uD83D\uDE97', value:false },
      { label:'SUV / VAN / EV', sublabel:`+${pricing.priplatek_suv} Kc k sade`, color:'#e67e22', icon:'\uD83D\uDE98', value:true },
    ];
    wizardTileSelect('TYP VOZIDLA', `${state.typ} | ${state.size}`, opts, false, v => {
      state.suv = v;
      if (mode === 'sada') step4vyvazeni();
      else step5pneu();
    });
  }

  function step4vyvazeni() {
    const base = cenik[state.typ][state.size];
    let current = base + (state.suv ? pricing.priplatek_suv : 0);
    const bezVyvPrice = current + pricing.sleva_bez_vyvazeni;
    const opts = [
      { label:'S VYVAZENIM', sublabel:`${current} Kc`, color:'#27ae60', icon:'\u2696', value:false },
      { label:'BEZ VYVAZENI', sublabel:`${pricing.sleva_bez_vyvazeni} Kc\n${bezVyvPrice} Kc`, color:'#e57373', icon:'\u2696', value:true },
    ];
    wizardTileSelect('VYVAZENI', `${state.size} | ${state.suv ? 'SUV/VAN/EV' : 'Osobni'}`, opts, true, v => {
      state.bezVyv = v;
      finalize();
    });
  }

  function step5pneu() {
    const base = cenik[state.typ][state.size];
    let current = base + (state.suv ? pricing.priplatek_suv : 0);
    const discounted = Math.max(0, current + pricing.sleva_pneu_od_nas);
    const opts = [
      { label:'NE', sublabel:`${current} Kc`, color:'#e74c3c', icon:'', value:false },
      { label:'ANO', sublabel:`sleva ${pricing.sleva_pneu_od_nas} Kc\n${discounted} Kc`, color:'#27ae60', icon:'', value:true },
    ];
    wizardTileSelect('PNEU OD NAS', null, opts, true, v => {
      state.pneuOdNas = v;
      finalize();
    });
  }

  function finalize() {
    const base = cenik[state.typ][state.size];
    let total = base;
    const parts = [];
    if (mode === 'komplet') { parts.push('Komplet. prezuti', state.typ); }
    else { parts.push('Sada za sadu'); }
    parts.push(state.size);

    if (state.suv) { total += pricing.priplatek_suv; parts.push('SUV/VAN/EV'); }
    if (state.bezVyv) { total += pricing.sleva_bez_vyvazeni; parts.push('bez vyv.'); }
    if (state.pneuOdNas) { total += pricing.sleva_pneu_od_nas; parts.push('pneu od nas'); }
    total = Math.max(0, total);

    customItems.push({ name: parts.join(' | '), price: total, qty: 1, detail: '' });
    renderCart();
  }

  // Start
  if (mode === 'komplet') {
    step1();
  } else {
    // Sada - preskocit typ (jen jeden)
    state.typ = Object.keys(cenik)[0];
    step2();
  }
}

// ---------------------------------------------------------------------------
// Wizard: Defekt
// ---------------------------------------------------------------------------
function showDefektWizard() {
  const defektCenik = pricing.defekt || DEFAULT_PRICING.defekt;
  const defektInfo = [
    { key:"Defekt do 6mm", sub:"Vcetne demontaze a montaze\npneumatiky a disku z auta", color:"#27ae60", icon:"\uD83D\uDD27" },
    { key:"Defekt od 6mm (hribkem)", sub:"Studena metoda\ntzv. hribkem", color:"#2196F3", icon:"\uD83C\uDF44" },
    { key:"Defekt v bocnici (hribkem)", sub:"Pokud je to mozne\ntzv. zesilenym hribkem", color:"#e67e22", icon:"\u26A0" },
    { key:"Netesnost kolem rafku", sub:"Vcetne demontaze a montaze\npneumatiky a disku z auta", color:"#9C27B0", icon:"\uD83D\uDCA7" },
  ];
  const opts = defektInfo.map(info => ({
    label: info.key,
    sublabel: `od ${defektCenik[info.key] || 0} Kc\n${info.sub}`,
    color: info.color,
    icon: info.icon,
    value: { name: info.key, price: defektCenik[info.key] || 0 },
  }));
  wizardTileSelect('OPRAVA DEFEKTU', 'Vyberte typ opravy', opts, false, v => {
    customItems.push({ name: `Oprava defektu | ${v.name}`, price: v.price, qty: 1, detail: v.name });
    renderCart();
  }, {
    source: 'defekt',
    getPin: (opt) => ({ name: opt.value.name, price: opt.value.price, icon: 'vymena', color: '#F44336' })
  });
}

// ---------------------------------------------------------------------------
// Wizard: Dilci ukony
// ---------------------------------------------------------------------------
function showDilciWizard() {
  const dilci = pricing.dilci || DEFAULT_PRICING.dilci;
  const rozmerove = dilci.rozmerove || {};
  const suvMult = dilci.suv_multiplier || 2;
  const pevne = dilci.pevne || {};

  const catStyles = {
    "Rozmerove ukony":{icon:"\uD83D\uDD27",color:"#2196F3"},
    "TPMS":{icon:"\uD83D\uDCE1",color:"#9C27B0"},
    "Vyvazeni":{icon:"\u2696",color:"#4CAF50"},
    "Manipulace":{icon:"\uD83D\uDCE6",color:"#607D8B"},
    "Olej a filtry":{icon:"\uD83D\uDEE2",color:"#FF9800"},
    "Brzdy":{icon:"\u26D4",color:"#F44336"},
    "Klimatizace R134a":{icon:"\u2744",color:"#00BCD4"},
    "Kontrola pred koupi":{icon:"\uD83D\uDD0D",color:"#795548"},
    "Cisteni interieru":{icon:"\uD83D\uDEBF",color:"#E91E63"},
    "Testy":{icon:"\uD83D\uDCCA",color:"#3F51B5"},
    "Ostatni":{icon:"\u2699",color:"#455A64"},
  };

  function step1() {
    const opts = [];
    if (Object.keys(rozmerove).length) {
      const allP = Object.values(rozmerove).flatMap(d => Object.values(d));
      const style = catStyles["Rozmerove ukony"] || {};
      opts.push({
        label:'Rozmerove ukony',
        sublabel:`od ${Math.min(...allP)} Kc\nDemontaz, montaz disku/pneu`,
        color:style.color, icon:style.icon,
        value:{ type:'rozmerove' },
      });
    }
    for (const [catName, catItems] of Object.entries(pevne)) {
      const style = catStyles[catName] || {icon:'\u2699',color:'#607D8B'};
      const prices = catItems.filter(it => it.price > 0).map(it => it.price);
      opts.push({
        label: catName,
        sublabel: prices.length ? `od ${Math.min(...prices)} Kc` : '',
        color: style.color, icon: style.icon,
        value: { type:'pevne', catName },
      });
    }
    wizardTileSelect('DILCI UKONY', 'Vyberte kategorii sluzby', opts, false, v => {
      if (v.type === 'rozmerove') step2rozmerovy();
      else step2pevny(v.catName);
    });
  }

  function step2rozmerovy() {
    const colors = ["#1abc9c","#3498db","#9b59b6","#e67e22","#e74c3c"];
    const opts = Object.entries(rozmerove).map(([ukon, sizes], i) => {
      const allP = Object.values(sizes);
      const sizeKeys = Object.keys(sizes);
      return {
        label: ukon,
        sublabel: `od ${Math.min(...allP)} Kc\n${sizeKeys[0]}-${sizeKeys[sizeKeys.length-1]}`,
        color: colors[i % colors.length], icon: '',
        value: ukon,
      };
    });
    wizardTileSelect('ROZMEROVE UKONY', 'Vyberte ukon', opts, false, ukon => step3rozmer(ukon));
  }

  function step3rozmer(ukon) {
    const sizes = rozmerove[ukon];
    const sizeColors = ["#1abc9c","#3498db","#9b59b6","#e67e22","#e74c3c","#2c3e50","#16a085"];
    const opts = Object.entries(sizes).map(([sz, price], i) => ({
      label: sz, sublabel: `${price} Kc`,
      color: sizeColors[i % sizeColors.length], icon: '',
      value: { sz, price },
    }));
    wizardTileSelect(`ROZMER - ${ukon}`, 'Zvolte rozmer kola', opts, true, v => step4suv(ukon, v.sz, v.price));
  }

  function step4suv(ukon, sz, basePrice) {
    const suvPrice = basePrice * suvMult;
    const opts = [
      { label:'OSOBNI VUZ', sublabel:`${basePrice} Kc`, color:'#27ae60', icon:'\uD83D\uDE97', value:false },
      { label:'SUV/VAN/EV/RF', sublabel:`x${suvMult} = ${suvPrice} Kc`, color:'#e67e22', icon:'\uD83D\uDE98', value:true },
    ];
    wizardTileSelect('TYP VOZIDLA', `${ukon} | ${sz}`, opts, true, isSuv => {
      const finalPrice = isSuv ? suvPrice : basePrice;
      const veh = isSuv ? 'SUV/VAN/EV/RF' : 'Osobni';
      step5qty(ukon, sz, veh, finalPrice);
    });
  }

  function step5qty(ukon, sz, veh, unitPrice) {
    const qtyOpts = [1,2,3,4,5,6,8].map(n => ({
      label: `${n} ks`, sublabel: `${n * unitPrice} Kc`,
      color: n === 4 ? '#27ae60' : '#3498db', icon: '',
      value: n,
    }));
    wizardTileSelect('POCET KUSU', `${ukon} | ${sz} | ${veh} | ${unitPrice} Kc/ks`, qtyOpts, true, qty => {
      customItems.push({ name:`${ukon} | ${sz} | ${veh}`, price:unitPrice, qty, detail:'' });
      renderCart();
    });
  }

  function step2pevny(catName) {
    const items = pevne[catName] || [];
    const colors = ["#1abc9c","#3498db","#9b59b6","#e67e22","#e74c3c","#27ae60","#2c3e50","#16a085"];
    const opts = items.map((item, i) => ({
      label: item.name,
      sublabel: item.price < 0 ? `${item.price} Kc (sleva)` : `${item.price} Kc`,
      color: colors[i % colors.length], icon: '',
      value: item,
    }));
    const catColor = (catStyles[catName] || {}).color || '#607D8B';
    const catIcon = (catStyles[catName] || {}).icon || '';
    wizardTileSelect(catName.toUpperCase(), 'Vyberte sluzbu', opts, false, v => {
      const qtyOpts = [1,2,3,4,5,6,8].map(n => ({
        label: `${n} ks`, sublabel: `${n * v.price} Kc`,
        color: n === 1 ? '#27ae60' : '#3498db', icon: '',
        value: n,
      }));
      wizardTileSelect('POCET KUSU', `${v.name} | ${v.price} Kc/ks`, qtyOpts, true, qty => {
        customItems.push({ name: v.name, price: v.price, qty, detail: catName });
        renderCart();
      });
    }, {
      source: `dilci:${catName}`,
      getPin: (opt) => ({ name: opt.value.name, price: opt.value.price, icon: '', color: catColor })
    });
  }

  step1();
}

// ---------------------------------------------------------------------------
// Custom Wizard - pruchod stromem (scitani cen)
// ---------------------------------------------------------------------------
function runCustomWizard(wiz, startPath, opts) {
  // opts (nepovinne, jen uskladneni): { prijem: true, evidCislo, prefill }
  // Uskladneni: nejdriv volba Prijem / Vydej (pripnuta polozka s cestou jde rovnou na prijem)
  if (isUskladneniWizard(wiz) && !(startPath && startPath.length) && !(opts && opts.prijem)) {
    showUskladneniVolba(wiz);
    return;
  }

  // Persistent overlay pro cely wizard
  let wizOverlay = null;

  const formScreen = wiz.formScreen || 0; // 0 = na konci, 1+ = cislo obrazovky
  // zachovat data z predchoziho behu; pri znovu-uskladneni predvyplnit zakaznika
  const collectedFormData = (opts && opts.prefill) ? { ...opts.prefill } : { ...(wiz._formData || {}) };
  const evidCislo = (opts && opts.evidCislo) || null;
  let pendingMultiply = 1;  // mnozstvi z uzlu s multiply, aplikuje se na konci

  function showMultiplyInput(node, accumulated, path) {
    if (wizOverlay) wizOverlay.remove();
    const unit = node.unit || 'ks';
    const unitPrice = node.price;

    const div = document.createElement('div');
    div.innerHTML = `
      <h2 style="text-align:center;margin-bottom:12px;">${node.label}</h2>
      <div style="text-align:center;font-size:14px;color:var(--text-muted);margin-bottom:16px;">
        Cena: ${unitPrice} Kc / ${unit}
      </div>
      <div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:16px;">
        <button class="btn btn-red qty-minus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">−</button>
        <input type="number" id="qty-input" value="1" min="1" style="
          font-size:32px;font-weight:700;text-align:center;width:120px;padding:10px;
          border-radius:8px;border:2px solid #444;background:#16213e;color:#fff;">
        <span style="font-size:18px;color:var(--text-muted);">${unit}</span>
        <button class="btn btn-green qty-plus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">+</button>
      </div>
      <div id="qty-total" style="text-align:center;font-size:22px;font-weight:700;color:var(--accent-yellow);margin-bottom:16px;">
        Celkem: ${unitPrice} Kc
      </div>
      <div style="display:flex;gap:16px;justify-content:center;flex-wrap:wrap;margin-bottom:8px;">
        <button class="btn qty-preset" data-val="10" style="background:#3498db;font-size:14px;padding:8px 14px;">10</button>
        <button class="btn qty-preset" data-val="50" style="background:#3498db;font-size:14px;padding:8px 14px;">50</button>
        <button class="btn qty-preset" data-val="100" style="background:#3498db;font-size:14px;padding:8px 14px;">100</button>
        <button class="btn qty-preset" data-val="200" style="background:#3498db;font-size:14px;padding:8px 14px;">200</button>
        <button class="btn qty-preset" data-val="500" style="background:#3498db;font-size:14px;padding:8px 14px;">500</button>
      </div>
      <div style="display:flex;gap:10px;justify-content:center;margin-top:16px;">
        <button class="btn btn-green qty-ok" style="padding:14px 40px;font-size:16px;">PRIDAT DO KOSIKU</button>
        <button class="btn btn-red qty-cancel" style="padding:14px 20px;font-size:14px;">ZRUSIT</button>
      </div>
    `;

    const { overlay } = openModal(div);
    wizOverlay = overlay;
    const qtyInput = div.querySelector('#qty-input');
    const totalDiv = div.querySelector('#qty-total');

    function updateTotal() {
      const qty = Math.max(1, parseInt(qtyInput.value) || 1);
      qtyInput.value = qty;
      totalDiv.textContent = `Celkem: ${qty * unitPrice} Kc`;
    }

    div.querySelector('.qty-minus').onclick = () => { qtyInput.value = Math.max(1, (parseInt(qtyInput.value) || 1) - 1); updateTotal(); };
    div.querySelector('.qty-plus').onclick = () => { qtyInput.value = (parseInt(qtyInput.value) || 1) + 1; updateTotal(); };
    qtyInput.oninput = updateTotal;

    div.querySelectorAll('.qty-preset').forEach(btn => {
      btn.onclick = () => { qtyInput.value = btn.dataset.val; updateTotal(); };
    });

    div.querySelector('.qty-cancel').onclick = () => {
      overlay.remove();
      runFromStart();
    };

    div.querySelector('.qty-ok').onclick = () => {
      const qty = Math.max(1, parseInt(qtyInput.value) || 1);
      const totalPrice = qty * unitPrice;
      accumulated.push({ label: `${node.label} ${qty}${unit}`, price: totalPrice });
      finishItem(accumulated, path);
      overlay.remove();
      runFromStart();
    };

    qtyInput.focus();
    qtyInput.select();
  }

  function showStep(node, accumulated, path, title, level) {
    // Pokud existuje predchozi overlay, odstranit
    if (wizOverlay) wizOverlay.remove();

    if (!node.children || !node.children.length) {
      // Listovy uzel s mnozstvim — zobrazit input
      if (node.multiply && node.price) {
        showMultiplyInput(node, accumulated, path);
        return;
      }
      // Listovy uzel — pridat do kosiku a VRATIT se na zacatek
      if (node.price) accumulated.push({ label: node.label, price: node.price });
      finishItem(accumulated, path);
      // Zpet na root pro dalsi vyber
      runFromStart();
      return;
    }

    const colors = ["#1abc9c","#3498db","#9b59b6","#e67e22","#e74c3c","#27ae60","#2c3e50","#16a085","#2196F3","#FF9800"];
    const fields = wiz.fields || [];
    const showFormHere = fields.length > 0 && formScreen === level;

    // Sestavit obsah
    const container = document.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;height:100%;';

    // Header
    let headerHtml = `<div style="width:100%;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;flex-shrink:0;padding:10px 10px 6px;gap:8px;box-sizing:border-box;">
      <div style="justify-self:start;">
        ${level > 1 ? '<button class="btn btn-blue wiz-back" style="font-size:14px;padding:10px 20px;">← Zpět</button>' : ''}
      </div>
      <div style="justify-self:center;text-align:center;">
        <div style="font-size:20px;font-weight:700;">${title.replace(/\\n/g, ' ')}</div>
      </div>
      <div style="justify-self:end;">
        <button class="btn btn-red wiz-cancel" style="font-size:13px;padding:10px 18px;">ZRUSIT</button>
      </div>
    </div>`;

    // Subtitle — pocet polozek v kosiku z tohoto wizardu
    const wizCartCount = customItems.filter(ci => ci._wizId === wiz._runId).length;
    if (wizCartCount > 0) {
      headerHtml += `<div style="text-align:center;color:var(--accent-yellow);font-size:13px;margin-bottom:6px;">V kosiku: ${wizCartCount} polozek z tohoto wizardu</div>`;
    }

    // Inline formular na teto obrazovce
    if (showFormHere) {
      headerHtml += `<div class="wiz-inline-form" style="display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;max-width:700px;margin:0 auto 8px;flex-shrink:0;">`;
      fields.forEach((f, i) => {
        if (f.type === 'checkbox') {
          headerHtml += `<div style="display:flex;align-items:center;gap:6px;">
            <input type="checkbox" class="wiz-inline-input" data-idx="${i}"
              ${collectedFormData[f.label] === 'Ano' ? 'checked' : ''}
              style="width:20px;height:20px;cursor:pointer;">
            <label style="font-size:13px;color:var(--text-muted);cursor:pointer;">${f.label}</label>
          </div>`;
        } else {
          headerHtml += `<div style="display:flex;align-items:center;gap:4px;">
            <label style="font-size:13px;color:var(--text-muted);white-space:nowrap;">${f.label}${f.required ? ' *' : ''}:</label>
            <input type="${f.type || 'text'}" class="wiz-inline-input" data-idx="${i}"
              value="${collectedFormData[f.label] || ''}"
              style="padding:6px 8px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:14px;width:160px;"
              placeholder="${f.label}">
          </div>`;
        }
      });
      headerHtml += `</div>`;
    }

    headerHtml += `<div class="wizard-grid-auto" style="flex:1;display:flex;align-items:center;justify-content:center;overflow:hidden;"></div>`;
    container.innerHTML = headerHtml;

    const { overlay, modal } = openModal(container);
    wizOverlay = overlay;
    modal.style.width = '95vw';
    modal.style.height = '95vh';
    modal.style.maxWidth = '100vw';
    modal.style.maxHeight = '100vh';
    modal.style.display = 'flex';
    modal.style.flexDirection = 'column';
    modal.style.padding = '0';

    container.querySelector('.wiz-cancel').onclick = () => { wizOverlay.remove(); wizOverlay = null; };

    const backBtn = container.querySelector('.wiz-back');
    if (backBtn) {
      backBtn.onclick = () => {
        if (wizardBackStack.length > 0) {
          wizOverlay.remove();
          wizOverlay = null;
          const goBack = wizardBackStack.pop();
          if (goBack) goBack();
        }
      };
    }

    const gridWrap = container.querySelector('.wizard-grid-auto');

    // Tile rendering (same as wizardTileSelect)
    requestAnimationFrame(() => {
      const options = node.children;
      const n = options.length;
      const areaW = gridWrap.clientWidth;
      const areaH = gridWrap.clientHeight;
      if (!areaW || !areaH) return;

      let bestCols = 1, bestSize = 0;
      for (let cols = 1; cols <= n; cols++) {
        const rows = Math.ceil(n / cols);
        const gap = 10;
        const maxW = (areaW - gap * (cols + 1)) / cols;
        const maxH = (areaH - gap * (rows + 1)) / rows;
        const size = Math.min(maxW, maxH);
        if (size > bestSize) { bestSize = size; bestCols = cols; }
      }

      const cols = bestCols;
      const rows = Math.ceil(n / cols);
      const gap = 10;
      const tileSize = Math.min(200, Math.floor(Math.min(
        (areaW - gap * (cols + 1)) / cols,
        (areaH - gap * (rows + 1)) / rows
      )));

      // Najit nejdelsi label pro urceni fontu (stejny algoritmus jako wizardTileSelect)
      const hasIcons = options.some(c => !!(c.icon));
      const maxLblLen = Math.max(...options.map(c => (c.label || '').length));
      const tilePadding = 16;
      const availTxtW = tileSize - tilePadding;
      let baseLblSz = hasIcons ? Math.floor(tileSize * 0.15) : Math.floor(tileSize * 0.22);
      const maxLns = hasIcons ? 2 : 3;
      while (baseLblSz > 10 && (maxLblLen * baseLblSz * 0.55) > availTxtW * maxLns) {
        baseLblSz--;
      }
      baseLblSz = Math.max(10, Math.min(baseLblSz, 28));
      const iconSz = Math.min(42, Math.max(16, Math.floor(tileSize * 0.25)));
      const subSz = Math.max(10, Math.floor(baseLblSz * 0.7));

      const grid = document.createElement('div');
      grid.style.cssText = `display:grid; grid-template-columns:repeat(${cols}, ${tileSize}px); grid-template-rows:repeat(${rows}, ${tileSize}px); gap:${gap}px;`;

      for (const child of options) {
        const cLabel = child.label || '';
        const cPrice = child.price || 0;
        const cIcon = child.icon ? iconChar(child.icon) : '';
        const hasIcon = !!cIcon;
        const cSub = cPrice ? `${cPrice}${child.percent ? '%' : ' Kc'}` : '';
        if (child.multiply && cPrice) {
          // Zobrazit jednotkovou cenu
        }

        const tile = document.createElement('div');
        const tileColor = child.color || colors[options.indexOf(child) % colors.length];
        tile.style.cssText = `
          background:${tileColor}; border-radius:12px;
          display:flex; flex-direction:column; align-items:center; justify-content:center;
          cursor:pointer; padding:8px; text-align:center; overflow:hidden;
          transition:transform 0.1s; position:relative;
        `;

        // Hvezdicka pro pripnuti — na vsechny dlazdice
        const canPin = true;
        const pinSource = `custom:${wiz.name}`;
        const accTotal = accumulated.reduce((s, a) => s + a.price, 0) + cPrice;
        const pinName = cLabel;
        const pinPrice = accTotal > 0 ? accTotal : cPrice;
        const pinTreePath = [...path, cLabel];
        let starHtml = '';
        if (canPin) starHtml = starHtmlPin(isPinned(pinSource, pinName));

        const lblSz = child.fontSize || baseLblSz;
        tile.innerHTML = `
          ${starHtml}
          ${hasIcon ? `<div style="font-size:${iconSz}px;margin-bottom:4px;line-height:1;color:#fff;">${cIcon}</div>` : ''}
          <div style="font-size:${lblSz}px;font-weight:700;line-height:1.2;overflow-wrap:anywhere;word-break:normal;">${cLabel.replace(/\\n/g, '<br>')}</div>
          ${cSub ? `<div style="font-size:${subSz}px;color:#e0e0e0;margin-top:4px;font-weight:700;">${child.multiply ? cPrice + (child.percent ? '%' : ' Kc') + '/' + (child.unit||'ks') : cSub}</div>` : ''}
        `;

        tile.onpointerdown = () => { tile.style.transform = 'scale(0.95)'; };
        tile.onpointerup = () => { tile.style.transform = ''; };
        tile.onpointerleave = () => { tile.style.transform = ''; };
        tile.onclick = () => {
          // Sebrat inline formular pokud je na teto obrazovce
          if (showFormHere && !collectInlineForm(container)) return;

          const newPath = [...path, cLabel];
          const newAcc = [...accumulated];

          // Uzel s multiply a cenu bez children — primo showMultiplyInput (jako Vyvazeni)
          if (child.multiply && cPrice && (!child.children || !child.children.length)) {
            showMultiplyInput(child, newAcc, newPath);
            return;
          }

          // Uzel s multiply a children — zeptat se na mnozstvi, ulozit, pokracovat do children
          if (child.multiply && child.children && child.children.length) {
            showMultiplyQuestion(child, newAcc, newPath, cLabel, level);
            return;
          }

          if (cPrice) newAcc.push({ label: cLabel, price: cPrice, percent: !!child.percent });

          if (child.children && child.children.length && !child.final) {
            wizardBackStack.push(() => showStep(node, accumulated, path, title, level));
            showStep(child, newAcc, newPath, cLabel, level + 1);
          } else {
            if (child.final) {
              // Koncove — formular, podpis, protokol
              showEndForm(() => {
                finishItem(newAcc, newPath);
                if (wizOverlay) { wizOverlay.remove(); wizOverlay = null; }

                function afterSignature(sigDataUrl) {
                  if (wiz.protocol) {
                    const protoItems = newAcc.map(a => ({ name: a.label, price: a.price }));
                    const uskladneni = isUskladneniWizard(wiz);
                    generateProtocolPDF(wiz.name, protoItems, collectedFormData, sigDataUrl, uskladneni ? evidCislo : null).then(async ({ doc, protoNo }) => {
                      if (!uskladneni) { showProtocol(doc, protoNo); return; }
                      // Zapis do evidence uskladneni
                      const datum = nowStr();
                      // Znovu-uskladneni pod stejnym cislem — jine jmeno PDF, at se neprepise puvodni protokol
                      const filename = evidCislo ? `protokol_${protoNo}_${uskladneniRazitko(datum)}.pdf` : `protokol_${protoNo}.pdf`;
                      try {
                        await uskladneniPrijem(protoNo, datum, collectedFormData, newAcc, filename, !!evidCislo);
                      } catch(e) {
                        console.warn('Evidence uskladneni — zapis selhal:', e);
                        alert('Pozor: zaznam se nepodarilo ulozit do evidence uskladneni. Protokol je ulozen.');
                      }
                      showProtocol(doc, protoNo, { filename });
                    });
                  }
                }
                if (wiz.signature) {
                  showSignaturePad((sigDataUrl) => afterSignature(sigDataUrl));
                } else {
                  afterSignature(null);
                }
              });
            } else {
              // Ne-final listovy uzel
              finishItem(newAcc, newPath);
              runFromStart();
            }
          }
        };
        // Dlouhe podrzeni = pripnout / odepnout z hlavni strany
        if (canPin) {
          naDlouhyStisk(tile, () => {
            togglePin(pinSource, pinName, pinPrice, child.icon || wiz.icon || 'default', tileColor, pinTreePath, child.percent);
            const nowPinned = isPinned(pinSource, pinName);
            const old = tile.querySelector('.pin-star');
            if (old) old.remove();
            if (nowPinned) tile.insertAdjacentHTML('afterbegin', starHtmlPin(true));
            hlaseniPinu(nowPinned ? '⭐ Připnuto na hlavní stranu' : 'Odepnuto z hlavní strany');
          });
        }
        grid.appendChild(tile);
      }
      gridWrap.appendChild(grid);
    });
  }

  // Sebere data z inline formulare na aktualni obrazovce
  function collectInlineForm(container) {
    const fields = wiz.fields || [];
    const inputs = container.querySelectorAll('.wiz-inline-input');
    for (const inp of inputs) {
      const idx = parseInt(inp.dataset.idx);
      const f = fields[idx];
      if (inp.type === 'checkbox') {
        collectedFormData[f.label] = inp.checked ? 'Ano' : 'Ne';
      } else {
        const val = inp.value.trim();
        if (f.required && !val) {
          alert(`Vyplnte pole: ${f.label}`);
          inp.focus();
          return false;
        }
        if (val) collectedFormData[f.label] = val;
      }
    }
    return true;
  }

  // Zobrazi formular na konci wizardu (pokud formScreen=0 a jsou pole)
  function showEndForm(onDone) {
    const fields = wiz.fields || [];
    // Pokud formular je na konkretni obrazovce (ne na konci), nebo neni zadny, rovnou done
    if (formScreen !== 0 || !fields.length) {
      applyFormData();
      onDone();
      return;
    }

    const div = document.createElement('div');
    div.innerHTML = `<h2 style="text-align:center;margin-bottom:16px;">${wiz.name} - Udaje</h2>`;

    const formDiv = document.createElement('div');
    formDiv.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;max-width:700px;margin:0 auto;';

    fields.forEach((f, i) => {
      if (f.type === 'checkbox') {
        formDiv.innerHTML += `
          <div style="margin-bottom:12px;display:flex;align-items:center;gap:8px;">
            <input type="checkbox" class="wiz-form-input" data-idx="${i}"
              ${collectedFormData[f.label] === 'Ano' ? 'checked' : ''}
              style="width:22px;height:22px;cursor:pointer;">
            <label style="font-size:15px;color:var(--text-muted);cursor:pointer;">${f.label}</label>
          </div>`;
      } else {
        formDiv.innerHTML += `
          <div style="margin-bottom:12px;">
            <label style="display:block;font-size:13px;color:var(--text-muted);margin-bottom:4px;">${f.label}${f.required ? ' *' : ''}:</label>
            <input type="${f.type || 'text'}" class="wiz-form-input" data-idx="${i}"
              value="${collectedFormData[f.label] || ''}"
              style="width:100%;padding:10px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:16px;"
              placeholder="${f.label}">
          </div>`;
      }
    });

    formDiv.innerHTML += `
      <div style="grid-column:1/-1;display:flex;gap:10px;justify-content:center;margin-top:8px;">
        <button class="btn btn-green wiz-form-ok" style="padding:12px 30px;font-size:15px;">POTVRDIT</button>
        <button class="btn btn-red wiz-form-cancel" style="padding:12px 20px;font-size:15px;">ZPET</button>
      </div>`;

    div.appendChild(formDiv);
    const { overlay } = openModal(div);

    div.querySelector('.wiz-form-cancel').onclick = () => overlay.remove();
    div.querySelector('.wiz-form-ok').onclick = () => {
      const inputs = div.querySelectorAll('.wiz-form-input');
      for (const inp of inputs) {
        const idx = parseInt(inp.dataset.idx);
        const f = fields[idx];
        if (inp.type === 'checkbox') {
          collectedFormData[f.label] = inp.checked ? 'Ano' : 'Ne';
        } else {
          const val = inp.value.trim();
          if (f.required && !val) {
            alert(`Vyplnte pole: ${f.label}`);
            inp.focus();
            return;
          }
          if (val) collectedFormData[f.label] = val;
        }
      }
      applyFormData();
      overlay.remove();
      onDone();
    };
  }

  function applyFormData() {
    // Ulozit formData ke vsem polozkam z tohoto wizardu
    for (const ci of customItems) {
      if (ci._wizId === wiz._runId) ci.formData = { ...collectedFormData };
    }
    wiz._formData = { ...collectedFormData };
  }

  // Uzel s multiply a children — zeptat se na mnozstvi hned, pak pokracovat
  function showMultiplyQuestion(node, accumulated, path, title, level) {
    if (wizOverlay) wizOverlay.remove();
    const unit = node.unit || 'ks';

    const div = document.createElement('div');
    div.innerHTML = `
      <h2 style="text-align:center;margin-bottom:12px;">${node.label}</h2>
      <div style="text-align:center;font-size:14px;color:var(--text-muted);margin-bottom:16px;">
        Kolik kusu?
      </div>
      <div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:16px;">
        <button class="btn btn-red qty-minus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">−</button>
        <input type="number" id="qty-input" value="${pendingMultiply}" min="1" style="
          font-size:32px;font-weight:700;text-align:center;width:120px;padding:10px;
          border-radius:8px;border:2px solid #444;background:#16213e;color:#fff;">
        <span style="font-size:18px;color:var(--text-muted);">${unit}</span>
        <button class="btn btn-green qty-plus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">+</button>
      </div>
      <div style="display:flex;gap:16px;justify-content:center;flex-wrap:wrap;margin-bottom:8px;">
        <button class="btn qty-preset" data-val="1" style="background:#27ae60;font-size:14px;padding:8px 14px;">1</button>
        <button class="btn qty-preset" data-val="2" style="background:#3498db;font-size:14px;padding:8px 14px;">2</button>
        <button class="btn qty-preset" data-val="4" style="background:#3498db;font-size:14px;padding:8px 14px;">4</button>
        <button class="btn qty-preset" data-val="5" style="background:#3498db;font-size:14px;padding:8px 14px;">5</button>
        <button class="btn qty-preset" data-val="6" style="background:#3498db;font-size:14px;padding:8px 14px;">6</button>
        <button class="btn qty-preset" data-val="8" style="background:#3498db;font-size:14px;padding:8px 14px;">8</button>
      </div>
      <div style="display:flex;gap:10px;justify-content:center;margin-top:16px;">
        <button class="btn btn-green qty-ok" style="padding:14px 40px;font-size:16px;">POKRACOVAT</button>
        <button class="btn btn-red qty-cancel" style="padding:14px 20px;font-size:14px;">ZRUSIT</button>
      </div>
    `;

    const { overlay } = openModal(div);
    wizOverlay = overlay;
    const qtyInput = div.querySelector('#qty-input');

    div.querySelector('.qty-minus').onclick = () => { qtyInput.value = Math.max(1, (parseInt(qtyInput.value) || 1) - 1); };
    div.querySelector('.qty-plus').onclick = () => { qtyInput.value = (parseInt(qtyInput.value) || 1) + 1; };
    div.querySelectorAll('.qty-preset').forEach(btn => {
      btn.onclick = () => { qtyInput.value = btn.dataset.val; };
    });

    div.querySelector('.qty-cancel').onclick = () => {
      overlay.remove();
      runFromStart();
    };

    div.querySelector('.qty-ok').onclick = () => {
      pendingMultiply = Math.max(1, parseInt(qtyInput.value) || 1);
      overlay.remove();
      // Pokracovat do children
      showStep(node, accumulated, path, title, level + 1);
    };

    qtyInput.focus();
    qtyInput.select();
  }

  // Zobrazit vyber mnozstvi (stejne UI jako showMultiplyInput) pro accumulated polozky — UNUSED, kept for reference
  function showMultiplyInputFromAcc(accumulated, path, onDone) {
    if (wizOverlay) wizOverlay.remove();
    const unitPrice = accumulated.reduce((s, a) => s + a.price, 0);
    const itemName = path.join(' | ');

    const div = document.createElement('div');
    div.innerHTML = `
      <h2 style="text-align:center;margin-bottom:12px;">${itemName}</h2>
      <div style="text-align:center;font-size:14px;color:var(--text-muted);margin-bottom:16px;">
        Cena: ${unitPrice} Kc / ks
      </div>
      <div style="display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:16px;">
        <button class="btn btn-red qty-minus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">−</button>
        <input type="number" id="qty-input" value="1" min="1" style="
          font-size:32px;font-weight:700;text-align:center;width:120px;padding:10px;
          border-radius:8px;border:2px solid #444;background:#16213e;color:#fff;">
        <span style="font-size:18px;color:var(--text-muted);">ks</span>
        <button class="btn btn-green qty-plus" style="font-size:24px;width:50px;height:50px;border-radius:50%;">+</button>
      </div>
      <div id="qty-total" style="text-align:center;font-size:22px;font-weight:700;color:var(--accent-yellow);margin-bottom:16px;">
        Celkem: ${unitPrice} Kc
      </div>
      <div style="display:flex;gap:16px;justify-content:center;flex-wrap:wrap;margin-bottom:8px;">
        <button class="btn qty-preset" data-val="2" style="background:#3498db;font-size:14px;padding:8px 14px;">2</button>
        <button class="btn qty-preset" data-val="4" style="background:#3498db;font-size:14px;padding:8px 14px;">4</button>
        <button class="btn qty-preset" data-val="5" style="background:#3498db;font-size:14px;padding:8px 14px;">5</button>
        <button class="btn qty-preset" data-val="6" style="background:#3498db;font-size:14px;padding:8px 14px;">6</button>
        <button class="btn qty-preset" data-val="8" style="background:#3498db;font-size:14px;padding:8px 14px;">8</button>
      </div>
      <div style="display:flex;gap:10px;justify-content:center;margin-top:16px;">
        <button class="btn btn-green qty-ok" style="padding:14px 40px;font-size:16px;">PRIDAT DO KOSIKU</button>
        <button class="btn btn-red qty-cancel" style="padding:14px 20px;font-size:14px;">ZRUSIT</button>
      </div>
    `;

    const { overlay } = openModal(div);
    wizOverlay = overlay;
    const qtyInput = div.querySelector('#qty-input');
    const totalDiv = div.querySelector('#qty-total');

    function updateTotal() {
      const qty = Math.max(1, parseInt(qtyInput.value) || 1);
      qtyInput.value = qty;
      totalDiv.textContent = `Celkem: ${qty * unitPrice} Kc`;
    }

    div.querySelector('.qty-minus').onclick = () => { qtyInput.value = Math.max(1, (parseInt(qtyInput.value) || 1) - 1); updateTotal(); };
    div.querySelector('.qty-plus').onclick = () => { qtyInput.value = (parseInt(qtyInput.value) || 1) + 1; updateTotal(); };
    qtyInput.oninput = updateTotal;

    div.querySelectorAll('.qty-preset').forEach(btn => {
      btn.onclick = () => { qtyInput.value = btn.dataset.val; updateTotal(); };
    });

    div.querySelector('.qty-cancel').onclick = () => {
      overlay.remove();
      runFromStart();
    };

    div.querySelector('.qty-ok').onclick = () => {
      const qty = Math.max(1, parseInt(qtyInput.value) || 1);
      // Vynasobit posledni polozku mnozstvim
      if (qty > 1 && accumulated.length) {
        accumulated[accumulated.length - 1] = {
          ...accumulated[accumulated.length - 1],
          label: `${accumulated[accumulated.length - 1].label} x${qty}`,
          price: accumulated[accumulated.length - 1].price * qty,
        };
      }
      finishItem(accumulated, path);
      overlay.remove();
      if (onDone) {
        onDone();
      } else {
        runFromStart();
      }
    };

    qtyInput.focus();
    qtyInput.select();
  }

  function finishItem(accumulated, path) {
    const hasPercent = accumulated.some(a => a.percent);
    const totalPrice = accumulated.reduce((s, a) => s + a.price, 0);
    const qty = pendingMultiply;  // mnozstvi z multiply uzlu
    pendingMultiply = 1;  // reset pro dalsi pruchod
    const nameParts = [wiz.name, ...path];
    let detail = accumulated.map(a => `${a.label}: ${a.price}${a.percent ? '%' : ' Kc'}`).join(', ');
    if (qty > 1) detail += ` | ${qty} ks`;
    // Pridat formularova data do detailu
    const fieldEntries = Object.entries(collectedFormData);
    if (fieldEntries.length) {
      detail += (detail ? ' | ' : '') + fieldEntries.map(([k,v]) => `${k}: ${v}`).join(', ');
    }
    customItems.push({
      name: nameParts.join(' | ') + (qty > 1 ? ` x${qty}` : ''),
      price: totalPrice * qty,
      qty: 1,
      detail,
      _percent: hasPercent,
      _wizId: wiz._runId,
      formData: { ...collectedFormData },
    });
    renderCart();
  }

  // Unikatni ID pro tuto session wizardu
  wiz._runId = Date.now();

  function runFromStart() {
    const steps = wiz.preSteps || [];
    const preAcc = [];

    function runStep(idx) {
      if (idx >= steps.length) {
        let rootTitle = wiz.name;
        if (isUskladneniWizard(wiz)) rootTitle += evidCislo ? ` – PŘÍJEM pod č. ${evidCislo}` : ' – PŘÍJEM';
        showStep(wiz.tree, [...preAcc], [], rootTitle, 1);
        return;
      }
      const step = steps[idx];
      if (wizOverlay) wizOverlay.remove();
      const container = document.createElement('div');
      container.style.cssText = 'display:flex;flex-direction:column;height:100%;';
      container.innerHTML = `
        <div style="width:100%;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;flex-shrink:0;padding:10px 10px 6px;gap:8px;box-sizing:border-box;">
          <div></div>
          <div style="justify-self:center;text-align:center;font-size:20px;font-weight:700;">${wiz.name}</div>
          <div style="justify-self:end;"><button class="btn btn-red wiz-prestep-cancel" style="font-size:13px;padding:10px 18px;">ZRUSIT</button></div>
        </div>
        <div style="text-align:center;font-size:18px;font-weight:700;margin-bottom:20px;color:var(--accent-yellow);">${step.label}</div>
        <div style="flex:1;display:flex;align-items:center;justify-content:center;">
          <div class="prestep-tiles" style="display:flex;gap:20px;flex-wrap:wrap;justify-content:center;max-width:900px;"></div>
        </div>
      `;
      const { overlay, modal: preModal } = openModal(container);
      preModal.style.padding = '0';
      wizOverlay = overlay;
      container.querySelector('.wiz-prestep-cancel').onclick = () => overlay.remove();
      const tilesDiv = container.querySelector('.prestep-tiles');
      const colors = ['#27ae60','#e74c3c','#3498db','#e67e22','#9b59b6','#1abc9c'];
      (step.options || []).forEach((opt, oi) => {
        const tile = document.createElement('div');
        const bg = opt.color || colors[oi % colors.length];
        tile.style.cssText = `background:${bg};border-radius:14px;min-width:170px;height:110px;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:pointer;text-align:center;padding:16px;transition:transform 0.1s;`;
        const priceText = opt.price ? `${opt.price > 0 ? '+' : ''}${opt.price} Kc` : '';
        tile.innerHTML = `<div style="font-size:20px;font-weight:700;line-height:1.2;">${opt.label}</div>${priceText ? `<div style="font-size:14px;color:rgba(255,255,255,0.85);margin-top:6px;font-weight:700;">${priceText}</div>` : ''}`;
        tile.onpointerdown = () => { tile.style.transform = 'scale(0.95)'; };
        tile.onpointerup = () => { tile.style.transform = ''; };
        tile.onpointerleave = () => { tile.style.transform = ''; };
        tile.onclick = () => {
          if (opt.price) preAcc.push({ label: opt.label, price: opt.price });
          runStep(idx + 1);
        };
        tilesDiv.appendChild(tile);
      });
    }

    runStep(0);
  }

  // Pokud je zadana startPath, navigovat na uzel ve stromu
  if (startPath && startPath.length) {
    let node = wiz.tree;
    let accumulated = [];
    for (const label of startPath) {
      const child = (node.children || []).find(c => c.label === label);
      if (!child) break;
      if (child.price) accumulated.push({ label: child.label, price: child.price });
      node = child;
    }
    showStep(node, accumulated, startPath, node.label || wiz.name, startPath.length + 1);
  } else {
    runFromStart();
  }
}

// ---------------------------------------------------------------------------
// Dokonceni objednavky
// ---------------------------------------------------------------------------
// Variabilni symbol prideluje jedno spolecne pocitadlo v datovem repu (zadal Tomas
// 26. 10. 2026): tablet i mobil si cislo vzdy vezmou odtud, takze jedna rada
// bez dvou stejnych cisel. Soucasny zapis dvou zarizeni pozna GitHub podle sha
// (409/422) a druhe si vezme dalsi cislo.
// Tvar: 90 + rok (2) + mesic (2) + poradi v mesici (4), tedy rijen 2026 od
// 9026100001, listopad od 9026110001 — mesic je i v cisle faktury.
// Bez internetu (nebo bez tokenu) vraci null a objednavka se dokoncit neda —
// technik ji udela mobilem.
const VS_DATA_PATH = 'vs_counter.json';

function vsZakladMesice() {
  const d = new Date();
  return Number(`90${String(d.getFullYear() % 100).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}0000`);
}

async function pridelitVS() {
  const zaklad = vsZakladMesice();
  if (IS_LOCAL_TEST) {
    const n = Math.max(zaklad, parseInt(localStorage.getItem('vs_test') || '0')) + 1;
    localStorage.setItem('vs_test', n);
    return String(n);
  }
  if (!GITHUB_TOKEN || !navigator.onLine) return null;
  const headers = { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' };
  const url = `https://api.github.com/repos/${GITHUB_DATA_REPO}/contents/${VS_DATA_PATH}`;
  try {
    for (let pokus = 0; pokus < 5; pokus++) {
      const meta = await fetch(url, { headers, cache: 'no-store' });
      let posledni = zaklad, sha = null;
      if (meta.ok) {
        const m = await meta.json();
        sha = m.sha;
        posledni = Math.max(posledni, parseInt(JSON.parse(decodeURIComponent(escape(atob(m.content.replace(/\s/g, ''))))).posledni) || 0);
      } else if (meta.status !== 404) {
        return null;
      }
      const vs = posledni + 1;
      const body = { message: `VS ${vs}`, content: utf8ToB64(JSON.stringify({ posledni: vs, zmeneno: new Date().toISOString() }) + '\n') };
      if (sha) body.sha = sha;
      const resp = await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (resp.ok) return String(vs);
      if (resp.status !== 409 && resp.status !== 422) return null;
    }
  } catch (e) {
    console.warn('Prideleni VS selhalo:', e);
  }
  return null;
}

async function showFinishDialog() {
  if (!Object.keys(cart).length && !customItems.length) {
    alert('Pridejte nejprve sluzby do kosiku.');
    return;
  }

  await migraceStratosfera();   // QR musi mit spravny ucet i v appce otevrene pres pulnoc

  const total = getTotal();
  const tlacitko = document.getElementById('btn-finish');
  if (tlacitko) tlacitko.disabled = true;
  const vs = await pridelitVS();
  if (tlacitko) tlacitko.disabled = false;
  if (!vs) {
    alert(GITHUB_TOKEN
      ? 'Bez internetu nejde objednavku dokoncit — cislo platby se prideluje pres internet.\n\nDokoncete ji na mobilu.'
      : 'Chybi GitHub token, objednavku nejde dokoncit (cislo platby se prideluje pres internet).\n\nZadejte token v Uskladneni, nebo ji dokoncete na mobilu.');
    return;
  }

  const platbaHtml = await eetPlatbaHtml();
  const div = document.createElement('div');
  div.className = 'finish-dialog';
  div.style.cssText = 'max-height:90vh;overflow-y:auto;';
  div.innerHTML = `
    <h2 style="margin:0 0 6px;">DOKONCENI OBJEDNAVKY</h2>
    <div style="font-size:18px;font-weight:700;color:var(--accent-red);margin:6px 0;">Celkova castka: ${total} Kc</div>
    <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">VS: ${vs}</div>
    <div style="margin:8px 0;">
      <label style="font-size:14px;">SPZ vozidla:</label>
      <input type="text" id="finish-spz" value="${currentSpz}" maxlength="10" autocapitalize="characters" style="text-transform:uppercase;">
    </div>
    <div style="margin:6px 0;">
      <button class="btn" id="finish-customer-btn" style="background:#8e44ad;font-size:13px;padding:6px 14px;">+ Údaje zákazníka</button>
    </div>
    <div id="finish-customer-form" style="display:none;background:#16213e;border-radius:8px;padding:10px;margin:6px 0;">
      <div style="display:flex;gap:6px;align-items:flex-end;margin-bottom:8px;">
        <div style="flex:1;">
          <label style="font-size:12px;color:var(--text-muted);">IČO:</label>
          <input type="text" id="finish-cust-ico" placeholder="Zadejte IČO" style="width:100%;padding:6px;border-radius:6px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:14px;">
        </div>
        <button class="btn btn-blue" id="finish-ares-btn" style="font-size:12px;padding:6px 12px;white-space:nowrap;">ARES</button>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
        <div>
          <label style="font-size:12px;color:var(--text-muted);">Název / Jméno:</label>
          <input type="text" id="finish-cust-name" style="width:100%;padding:6px;border-radius:6px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:13px;">
        </div>
        <div>
          <label style="font-size:12px;color:var(--text-muted);">DIČ:</label>
          <input type="text" id="finish-cust-dic" style="width:100%;padding:6px;border-radius:6px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:13px;">
        </div>
        <div style="grid-column:1/-1;">
          <label style="font-size:12px;color:var(--text-muted);">Adresa:</label>
          <input type="text" id="finish-cust-addr" style="width:100%;padding:6px;border-radius:6px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:13px;">
        </div>
      </div>
    </div>
    <div>
      <label><input type="checkbox" id="finish-print"> Vygenerovat fakturu (PDF)</label>
    </div>
    <div style="margin:8px 0;">
      <div style="font-size:13px;margin-bottom:4px;">QR kod pro platbu:</div>
      <div style="display:flex;justify-content:center;">
        <div id="finish-qr" style="background:#fff;padding:8px;border-radius:8px;display:inline-block;max-width:180px;max-height:180px;overflow:hidden;"></div>
      </div>
      <div style="font-size:11px;color:var(--text-muted);font-style:italic;margin-top:4px;">(naskenujte v bankovni aplikaci)</div>
      <div id="finish-spayd-debug" style="font-size:10px;color:#666;margin-top:6px;word-break:break-all;"></div>
    </div>
    ${platbaHtml}
    <button class="btn btn-green" id="finish-confirm" style="font-size:16px;padding:12px 40px;margin-top:6px;">POTVRDIT</button>
  `;

  const { overlay } = openModal(div);

  // QR - generovat s SPZ ve zprave
  const qrDiv = div.querySelector('#finish-qr');
  const debugDiv = div.querySelector('#finish-spayd-debug');

  function regenerateQR() {
    const spz = div.querySelector('#finish-spz').value.trim().toUpperCase();
    const msg = spz ? `Pneuservis ${spz}` : 'Pneuservis';
    const spayd = generateSpayd(
      settings.banka_iban || '', total,
      settings.mena || 'CZK', msg, vs
    );
    qrDiv.innerHTML = '';
    debugDiv.textContent = spayd;
    if (typeof QRCode !== 'undefined') {
      new QRCode(qrDiv, {
        text: spayd, width: 150, height: 150,
        colorDark: '#000000', colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M,
      });
      // Omezit velikost vygenerovaneho obrazku
      const img = qrDiv.querySelector('img');
      if (img) { img.style.maxWidth = '150px'; img.style.maxHeight = '150px'; }
      const canvas = qrDiv.querySelector('canvas');
      if (canvas) { canvas.style.maxWidth = '150px'; canvas.style.maxHeight = '150px'; }
    }
  }

  regenerateQR();
  div.querySelector('#finish-spz').addEventListener('input', regenerateQR);

  eetPlatbaZapoj(div);

  // Udaje zakaznika - toggle formular
  div.querySelector('#finish-customer-btn').onclick = () => {
    const form = div.querySelector('#finish-customer-form');
    form.style.display = form.style.display === 'none' ? 'block' : 'none';
  };

  // ARES lookup
  div.querySelector('#finish-ares-btn').onclick = async () => {
    const ico = div.querySelector('#finish-cust-ico').value.trim();
    if (!ico) { alert('Zadejte IČO'); return; }
    const btn = div.querySelector('#finish-ares-btn');
    btn.disabled = true; btn.textContent = '...';
    try {
      const resp = await fetch(`https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${ico}`);
      if (resp.ok) {
        const data = await resp.json();
        div.querySelector('#finish-cust-name').value = data.obchodniJmeno || '';
        div.querySelector('#finish-cust-dic').value = data.dic || '';
        const addr = data.sidlo || {};
        const addrParts = [addr.nazevUlice, addr.cisloDomovni ? (addr.cisloOrientacni ? `${addr.cisloDomovni}/${addr.cisloOrientacni}` : addr.cisloDomovni) : '', addr.nazevObce, addr.psc].filter(Boolean);
        div.querySelector('#finish-cust-addr').value = addrParts.join(', ');
      } else {
        alert('IČO nenalezeno v ARES');
      }
    } catch(e) {
      alert('Chyba při hledání v ARES: ' + e.message);
    }
    btn.disabled = false; btn.textContent = 'ARES';
  };

  div.querySelector('#finish-confirm').onclick = async () => {
    const spz = div.querySelector('#finish-spz').value.trim().toUpperCase();
    if (!spz) { alert('Zadejte prosim SPZ vozidla.'); return; }

    const platbaBox = div.querySelector('#finish-platba');
    const platba = platbaBox ? platbaBox.dataset.vybrano : undefined;
    if (platbaBox && !platba) { alert('Vyberte, jak zákazník platí.'); return; }

    const doPrint = div.querySelector('#finish-print').checked;

    // Pripravit polozky
    const items = [];
    for (const ci of customItems) {
      items.push({ name: ci.name, price: ci.price, qty: ci.qty });
    }
    for (const [idx, qty] of Object.entries(cart)) {
      items.push({ name: services[idx].name, price: services[idx].price, qty });
    }

    // Udaje zakaznika
    const customer = {
      name: (div.querySelector('#finish-cust-name') || {}).value || '',
      ico: (div.querySelector('#finish-cust-ico') || {}).value || '',
      dic: (div.querySelector('#finish-cust-dic') || {}).value || '',
      addr: (div.querySelector('#finish-cust-addr') || {}).value || '',
    };

    let invoiceNo = '';
    if (doPrint) {
      const potvrdit = div.querySelector('#finish-confirm');
      potvrdit.disabled = true;   // dvojklik nesmi spotrebovat dve cisla faktury
      invoiceNo = await generateInvoicePDF(spz, total, items, customer);
      potvrdit.disabled = false;
      if (!invoiceNo) { alert(FAKTURA_BEZ_CISLA); return; }
    }

    // Ulozit zakazku
    const order = {
      datum: nowStr(),
      spz,
      polozky: items,
      celkem: total,
      faktura: invoiceNo,
      customer: (customer.name || customer.ico) ? customer : undefined,
      stav: 'dokoncena',
      vs,   // variabilni symbol QR platby — at jde platbu z banky priradit k zakazce
      platba,   // hotove / qr / karta / prevod (jen se zapnutym EET)
      _backed_up: false,
    };
    const potvrzeni = div.querySelector('#finish-confirm');
    potvrzeni.disabled = true;   // dvojklik nesmi zalozit dve zakazky ani dve trzby
    const orderId = await db.addOrder(order);
    order.id = orderId;

    // EET: hotovost, QR i karta u pultu se eviduji hned; faktura placena pozdeji prevodem ne.
    // Kdyz odpoved neprijde do limitu, trzba zustane ve fronte a dilna neceka.
    let eet = null;
    if (platba && platba !== 'prevod' && total > 0) {
      try {
        eet = await eetZaloz({ cislo: String(vs), castka: total, spz, platba });
        if (eet) { potvrzeni.textContent = 'POSÍLÁM DO EET…'; order.eet = eet.id; db._db.transaction('orders', 'readwrite').objectStore('orders').put(order); eet = await eetOdesli(eet); }
      } catch (e) { console.error('EET:', e); alert('EET: tržbu se nepovedlo založit (' + e.message + '). Zaevidujte ji v aplikaci MOJE eet.'); }
    }

    // Zalohovat na GitHub (async, nezdrzuje UI)
    backupOrderToGitHub(order).then(() => {
      if (order._backed_up && order.id) {
        const tx = db._db.transaction('orders', 'readwrite');
        tx.objectStore('orders').put(order);
      }
    });

    clearCart();
    closeModal(overlay);
    alert(`Objednavka pro ${spz} byla dokoncena!${eet ? '\n\n' + eetPopis(eet) : ''}`);
  };
}

// ---------------------------------------------------------------------------
// Rychly prehled zakazek (bez hesla)
// ---------------------------------------------------------------------------
async function showQuickOrders() {
  const allOrders = await db.getOrders();
  const div = document.createElement('div');
  div.innerHTML = `
    <h2 style="text-align:center;margin-bottom:10px;">ZAKAZKY</h2>
    <input type="text" id="qo-filter" placeholder="Hledat SPZ..." style="padding:8px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:14px;width:200px;margin-bottom:10px;">
    <div id="qo-list" style="max-height:60vh;overflow-y:auto;"></div>
  `;

  const { overlay } = openModal(div, 'admin-modal');

  function renderList(filter) {
    const listDiv = div.querySelector('#qo-list');
    listDiv.innerHTML = '';
    const ft = (filter || '').toUpperCase();
    const filtered = allOrders.filter(o => !ft || (o.spz || '').toUpperCase().includes(ft)).reverse();
    if (!filtered.length) {
      listDiv.innerHTML = '<p style="text-align:center;color:var(--text-muted);">Zadne zakazky</p>';
      return;
    }
    for (const o of filtered) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;margin-bottom:4px;background:#16213e;border-radius:8px;';
      const polStr = (o.polozky || []).map(p => p.name.split('|').pop().trim()).join(', ');
      row.innerHTML = `
        <div style="flex:1;">
          <div style="font-weight:700;font-size:14px;">${o.spz || '?'} <span style="color:var(--text-muted);font-weight:400;font-size:12px;">${o.datum || ''}</span></div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">${polStr.substring(0, 60)}</div>
        </div>
        <div style="text-align:right;margin-left:10px;">
          <div style="font-weight:700;font-size:14px;color:var(--accent-yellow);">${o.celkem || 0} Kc</div>
          <div style="font-size:11px;color:var(--text-muted);">${o.faktura || 'bez faktury'}</div>
        </div>
        ${o.eet ? '<button class="btn btn-red qo-storno-btn" style="margin-left:10px;font-size:12px;padding:6px 12px;white-space:nowrap;">STORNO</button>' : ''}
        <button class="btn btn-green qo-invoice-btn" style="margin-left:10px;font-size:12px;padding:6px 12px;white-space:nowrap;">${o.faktura ? 'ZNOVU' : 'FAKTURA'}</button>
      `;
      const stornoBtn = row.querySelector('.qo-storno-btn');
      if (stornoBtn) stornoBtn.onclick = async () => {
        stornoBtn.disabled = true;
        const s = await eetStorno(o.eet).catch(e => { alert('EET: storno se nepovedlo (' + e.message + ').'); return null; });
        if (s) alert(`Storno ${s.t.celk_trzba} Kč. ${eetPopis(s)}`);
        stornoBtn.disabled = false;
      };
      row.querySelector('.qo-invoice-btn').onclick = async (e) => {
        const btn = e.target;
        btn.disabled = true;
        btn.textContent = '...';
        const items = (o.polozky || []).map(p => ({ name: p.name, price: p.price, qty: p.qty || 1 }));
        // ZNOVU vytiskne fakturu pod jejim cislem; nove cislo jen u zakazky bez faktury
        // (nebo s fakturou ze starsi rady, napr. SP-, kdy se meni udaje firmy)
        // Fakturu vystavuje firma, ktera zakazku delala (do 31. 12. 2026 FO Baar)
        const firma = firmaZakazky(o);
        const stejnaRada = o.faktura && o.faktura.startsWith(fakturaPismena(firma) + '-');
        const invoiceNo = await generateInvoicePDF(o.spz || '', o.celkem || 0, items, o.customer || {}, stejnaRada ? o.faktura : null, firma);
        if (!invoiceNo) {
          alert(FAKTURA_BEZ_CISLA);
          btn.textContent = o.faktura ? 'ZNOVU' : 'FAKTURA';
          btn.disabled = false;
          return;
        }
        // Aktualizovat zakazku s cislem faktury
        if (!o.faktura) {
          o.faktura = invoiceNo;
          try {
            const tx = db._db.transaction('orders', 'readwrite');
            tx.objectStore('orders').put(o);
          } catch(e) {}
        }
        btn.textContent = invoiceNo;
        setTimeout(() => { btn.textContent = o.faktura ? 'ZNOVU' : 'FAKTURA'; btn.disabled = false; }, 3000);
      };
      listDiv.appendChild(row);
    }
  }

  renderList('');
  div.querySelector('#qo-filter').oninput = e => renderList(e.target.value);
}

// ---------------------------------------------------------------------------
// PDF generovani (jsPDF)
// ---------------------------------------------------------------------------
// cislo = uz vystavene cislo (tisk znovu); bez nej se prideli nove. Vraci null,
// kdyz cislo nejde pridelit — PDF pak nevznikne.
async function generateInvoicePDF(spz, total, items, customer, cislo, firma = settings) {
  const invoiceNo = cislo || await pridelitCisloFaktury(firma);
  if (!invoiceNo) return null;
  const s = firma;
  const today = todayStr();
  const due = dueStr();
  const isVatPayer = !!(s.dic);  // platce DPH jen pokud ma DIC

  // jsPDF
  const doc = createPDF();

  // Hlavicka
  doc.setFontSize(20);
  doc.text(isVatPayer ? 'FAKTURA – DAŇOVÝ DOKLAD' : 'FAKTURA', 105, 20, { align: 'center' });
  doc.setFontSize(11);
  doc.text(`Číslo: ${invoiceNo}`, 105, 28, { align: 'center' });

  // Dodavatel / Odberatel
  let y = 40;
  doc.setFontSize(11);
  doc.setFont(undefined, 'bold');
  doc.text('Dodavatel:', 14, y);
  doc.text('Odběratel:', 110, y);
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  y += 7;
  const cust = customer || {};
  doc.text(s.firma || '', 14, y);
  doc.text(cust.name || `SPZ: ${spz}`, 110, y);
  y += 6;
  doc.text(`IČO: ${s.ico || ''}`, 14, y);
  if (cust.ico) doc.text(`IČO: ${cust.ico}`, 110, y);
  y += 6;
  doc.text(s.dic ? `DIČ: ${s.dic}` : 'Neplátce DPH', 14, y);
  if (cust.dic) doc.text(`DIČ: ${cust.dic}`, 110, y);
  y += 6;
  doc.text(s.adresa || '', 14, y);
  if (cust.addr) doc.text(cust.addr, 110, y);
  y += 6;
  doc.text(`Tel: ${s.telefon || ''}`, 14, y);
  if (!cust.name) doc.text(`SPZ: ${spz}`, 110, y);
  else doc.text(`SPZ: ${spz}`, 110, y);
  y += 10;

  // Datumy
  doc.text(`Datum vystavení: ${today}`, 14, y);
  doc.text(`Datum splatnosti: ${due}`, 100, y);
  if (isVatPayer) {
    // DUZP je povinna nalezitost danoveho dokladu; sluzba se dela na miste, takze je to den vystaveni
    y += 6;
    doc.text(`Datum uskutečnění plnění: ${today}`, 14, y);
  }
  if (s.rejstrik) {
    y += 6;
    doc.setFontSize(8);
    doc.text(`Zapsáno v obchodním rejstříku, spisová značka ${s.rejstrik}`, 14, y);
    doc.setFontSize(10);
  }
  y += 10;

  // Tabulka
  doc.setFillColor(52, 73, 94);
  doc.setTextColor(255, 255, 255);
  doc.setFont(undefined, 'bold');
  doc.setFontSize(10);
  doc.rect(14, y, 182, 8, 'F');
  doc.text('#', 17, y + 6);
  doc.text('Služba', 25, y + 6);
  doc.text('Počet', 120, y + 6);
  doc.text('Cena/ks', 142, y + 6);
  doc.text('Celkem', 172, y + 6);
  y += 10;

  doc.setTextColor(0, 0, 0);
  doc.setFont(undefined, 'normal');
  items.forEach((item, i) => {
    if (y > 260) { doc.addPage(); y = 20; }
    doc.text(String(i + 1), 17, y + 5);
    doc.text(item.name.substring(0, 45), 25, y + 5);
    doc.text(String(item.qty), 125, y + 5);
    doc.text(`${item.price} Kč`, 145, y + 5);
    doc.text(`${item.price * item.qty} Kč`, 175, y + 5);
    doc.rect(14, y, 182, 7);
    y += 7;
  });

  y += 5;
  if (isVatPayer) {
    const dphRate = s.dph_sazba || 21;
    const zaklad = total / (1 + dphRate / 100);
    const dph = total - zaklad;
    doc.setFontSize(10);
    doc.text(`Základ daně: ${Math.round(zaklad)} Kč`, 196, y, { align: 'right' });
    y += 6;
    doc.text(`DPH ${dphRate}%: ${Math.round(dph)} Kč`, 196, y, { align: 'right' });
    y += 8;
  }
  doc.setFont(undefined, 'bold');
  doc.setFontSize(12);
  doc.text(`CELKEM K ÚHRADĚ: ${total} Kč`, 196, y, { align: 'right' });
  if (!isVatPayer) {
    y += 6;
    doc.setFont(undefined, 'normal');
    doc.setFontSize(9);
    doc.text('Nejsme plátci DPH.', 196, y, { align: 'right' });
  }
  y += 10;

  // Bankovni udaje
  doc.setFont(undefined, 'normal');
  doc.setFontSize(10);
  doc.text(`IBAN: ${s.banka_iban || ''}`, 14, y);
  y += 6;
  doc.text(`BIC/SWIFT: ${s.banka_bic || ''}`, 14, y);
  y += 10;

  // QR do PDF
  const spayd = generateSpayd(
    s.banka_iban || '', total, s.mena || 'CZK',
    `Faktura ${invoiceNo}`,
    invoiceNo.replace('FA-', '').replace(/-/g, ''), s
  );
  try {
    const qrCanvas = document.createElement('canvas');
    // Use QRCode library to generate on a canvas element
    const tempDiv = document.createElement('div');
    tempDiv.style.display = 'none';
    document.body.appendChild(tempDiv);
    await new Promise(resolve => {
      new QRCode(tempDiv, {
        text: spayd, width: 256, height: 256,
        colorDark: '#000000', colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M,
      });
      setTimeout(resolve, 100);
    });
    const qrImg = tempDiv.querySelector('canvas');
    if (qrImg) {
      doc.setFont(undefined, 'bold');
      doc.text('QR platba:', 14, y);
      y += 3;
      doc.addImage(qrImg.toDataURL(), 'PNG', 14, y, 40, 40);
      y += 45;
    }
    tempDiv.remove();
  } catch (e) { /* QR se nepodarilo */ }

  // Paticka
  doc.setFont(undefined, 'italic');
  doc.setFontSize(8);
  doc.text('Děkujeme za Vaši důvěru. Tento doklad byl vygenerován elektronicky.', 105, 285, { align: 'center' });

  // Ulozit do IndexedDB a stahnout
  const pdfBlob = doc.output('blob');
  const filename = `${invoiceNo}_${spz}.pdf`;
  await db.saveInvoice(filename, pdfBlob);

  // Odeslat na Google Drive
  uploadToDrive(pdfBlob, filename, 'faktura');

  // Stahnout / otevrit
  const url = URL.createObjectURL(pdfBlob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);

  return invoiceNo;
}

// ---------------------------------------------------------------------------
// Evidence zakazek
// ---------------------------------------------------------------------------
async function showOrders() {
  const orders = await db.getOrders();
  const div = document.createElement('div');
  div.innerHTML = `
    <h2>EVIDENCE ZAKAZEK</h2>
    <div style="margin-bottom:10px;">
      <input type="text" id="orders-filter" placeholder="Hledat SPZ..." style="padding:8px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:14px;width:200px;">
    </div>
    <div style="max-height:55vh;overflow-y:auto;">
      <table class="orders-table">
        <thead><tr><th>Datum</th><th>SPZ</th><th>Sluzby</th><th>Celkem</th><th>Faktura</th><th>Stav</th></tr></thead>
        <tbody id="orders-tbody"></tbody>
      </table>
    </div>
    <div id="order-detail" style="margin-top:12px;padding:10px;background:#16213e;border-radius:8px;color:var(--text-muted);font-size:12px;">Kliknete na zakazku pro detail</div>
  `;

  const { overlay } = openModal(div, 'admin-modal');

  function renderOrders(filter) {
    const tbody = div.querySelector('#orders-tbody');
    tbody.innerHTML = '';
    const ft = (filter || '').toUpperCase();
    for (const o of orders) {
      if (ft && !(o.spz || '').toUpperCase().includes(ft)) continue;
      const polStr = (o.polozky || []).map(p => `${p.name} x${p.qty}`).join(', ');
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${o.datum||''}</td><td>${o.spz||''}</td><td>${polStr}</td><td>${o.celkem||0} Kc</td><td>${o.faktura||'-'}</td><td>${o.stav||''}</td>`;
      tr.onclick = () => {
        const lines = [`Datum: ${o.datum}  SPZ: ${o.spz}  Faktura: ${o.faktura||'-'}  Stav: ${o.stav}`,
          `Celkem: ${o.celkem} Kc`, 'Polozky:'];
        for (const p of (o.polozky||[])) {
          lines.push(`  - ${p.name} x${p.qty} @ ${p.price} Kc = ${p.price*p.qty} Kc`);
        }
        div.querySelector('#order-detail').textContent = lines.join('\n');
        div.querySelector('#order-detail').style.whiteSpace = 'pre-wrap';
        div.querySelector('#order-detail').style.color = '#fff';
      };
      tbody.appendChild(tr);
    }
  }
  renderOrders('');
  div.querySelector('#orders-filter').oninput = e => renderOrders(e.target.value);
}

// ---------------------------------------------------------------------------
// Historie faktur
// ---------------------------------------------------------------------------
async function showInvoices() {
  const ids = await db.getAllInvoiceIds();
  const div = document.createElement('div');
  div.innerHTML = `<h2>HISTORIE FAKTUR</h2>`;

  if (!ids.length) {
    div.innerHTML += '<p style="text-align:center;color:var(--text-muted);">Zadne faktury</p>';
  } else {
    const list = document.createElement('div');
    list.style.maxHeight = '60vh';
    list.style.overflowY = 'auto';
    for (const id of ids.reverse()) {
      const btn = document.createElement('div');
      btn.className = 'cart-item';
      btn.innerHTML = `<span class="cart-item-name">${id}</span><span class="cart-item-price">PDF</span>`;
      btn.onclick = async () => {
        const rec = await db.getInvoice(id);
        if (rec && rec.blob) {
          const url = URL.createObjectURL(rec.blob);
          window.open(url, '_blank');
          setTimeout(() => URL.revokeObjectURL(url), 10000);
        }
      };
      list.appendChild(btn);
    }
    div.appendChild(list);
  }

  openModal(div);
}

// ---------------------------------------------------------------------------
// Administrace
// ---------------------------------------------------------------------------
async function showAdmin() {
  const storedHash = settings.admin_password_hash || '';

  if (!storedHash) {
    const pwd = prompt('Nastavte heslo pro administraci:');
    if (!pwd) return;
    const pwd2 = prompt('Zopakujte heslo:');
    if (pwd !== pwd2) { alert('Hesla se neshoduji!'); return; }
    settings.admin_password_hash = await hashPassword(pwd);
    await db.setKV('settings', settings);
    openAdminWindow();
    return;
  }

  const pwd = prompt('Zadejte heslo pro administraci:');
  if (!pwd) return;
  const h = await hashPassword(pwd);
  if (h !== storedHash) { alert('Spatne heslo!'); return; }

  openAdminWindow();
}

let _adminWindow = null;
function openAdminWindow() {
  // Pokud uz existuje otevrene admin okno, aktivovat ho
  if (_adminWindow && !_adminWindow.closed) {
    _adminWindow.focus();
    return;
  }
  const w = Math.min(960, screen.availWidth);
  const h = Math.min(700, screen.availHeight);
  const left = screen.availWidth - w;
  const top = 0;
  _adminWindow = window.open(
    location.pathname + '?admin=1',
    'pneu-admin',
    `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`
  );
}

// Standalone admin (pro ?admin=1 v URL a samostatne okno)
function openAdminStandalone() {
  const div = document.createElement('div');
  div.style.maxWidth = '900px';
  div.style.margin = '0 auto';
  div.style.padding = '20px';
  div.innerHTML = `
    <h2>ADMINISTRACE</h2>
    <div class="admin-tabs">
      <button class="admin-tab active" data-tab="wizards">Wizardy</button>
      <button class="admin-tab" data-tab="firm">Udaje firmy</button>
      <button class="admin-tab" data-tab="pricing">Ceniky prezuti</button>
      <button class="admin-tab" data-tab="orders">Zakazky</button>
      <button class="admin-tab" data-tab="invoices">Faktury</button>
      <button class="admin-tab" data-tab="protocols">Protokoly</button>
      <button class="admin-tab" data-tab="blank_protocol">Prazdny protokol</button>
      <button class="admin-tab" data-tab="eet">EET</button>
      <button class="admin-tab" data-tab="password">Zmena hesla</button>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin:8px 0;">
      <button class="btn btn-red" id="btn-revert-github" style="font-size:13px;padding:8px 16px;">⏪ VRATIT POSLEDNI ZMENU</button>
      <button class="btn btn-blue" id="btn-save-local" style="font-size:15px;padding:10px 24px;">ULOZIT</button>
      <button class="btn" id="btn-share-pins" style="font-size:13px;padding:8px 16px;background:#FF9800;">SDILET PINY</button>
      <button class="btn btn-green" id="btn-push-github" style="font-size:15px;padding:10px 24px;">APLIKOVAT NA GITHUB</button>
    </div>
    <div class="admin-content" id="admin-content"></div>
  `;
  document.body.appendChild(div);

  const tabs = div.querySelectorAll('.admin-tab');
  tabs.forEach(tab => {
    tab.onclick = () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      renderAdminTab(tab.dataset.tab, div.querySelector('#admin-content'), null);
    };
  });
  renderAdminTab('wizards', div.querySelector('#admin-content'), null);

  div.querySelector('#btn-revert-github').onclick = async () => {
    const btn = div.querySelector('#btn-revert-github');
    btn.disabled = true;
    const ok = await revertConfigOnGitHub();
    if (ok) {
      btn.textContent = 'VRACENO ✓';
      setTimeout(() => { btn.textContent = '⏪ VRATIT POSLEDNI ZMENU'; btn.disabled = false; }, 3000);
    } else { btn.disabled = false; }
  };
  div.querySelector('#btn-save-local').onclick = async () => {
    const btn = div.querySelector('#btn-save-local');
    btn.disabled = true;
    await Promise.all([
      db.setKV('services', services),
      db.setKV('settings', settings),
      db.setKV('pricing', pricing),
      db.setKV('customWizards', customWizards),
      db.setKV('pinnedItems', pinnedItems),
    ]);
    // Oznamit hlavnimu oknu ze se data zmenila
    if (window._adminChannel) window._adminChannel.postMessage('reload');
    btn.textContent = 'ULOZENO ✓';
    setTimeout(() => { btn.textContent = 'ULOZIT'; btn.disabled = false; }, 2000);
  };
  div.querySelector('#btn-share-pins').onclick = async () => {
    const btn = div.querySelector('#btn-share-pins');
    btn.disabled = true;
    btn.textContent = 'SDILIM...';
    const ok = await pushConfigToGitHub();
    if (ok) {
      btn.textContent = 'SDILENO ✓';
      setTimeout(() => { btn.textContent = 'SDILET PINY'; btn.disabled = false; }, 2000);
    } else { btn.textContent = 'SDILET PINY'; btn.disabled = false; }
  };
  div.querySelector('#btn-push-github').onclick = async () => {
    const btn = div.querySelector('#btn-push-github');
    btn.textContent = 'UKLADAM...';
    btn.disabled = true;
    const ok = await pushConfigToGitHub();
    if (ok) {
      btn.textContent = 'ULOZENO ✓';
      btn.style.background = '#27ae60';
      setTimeout(() => { btn.textContent = 'APLIKOVAT NA GITHUB'; btn.disabled = false; }, 3000);
    } else { btn.textContent = 'APLIKOVAT NA GITHUB'; btn.disabled = false; }
  };
}

function renderAdminTab(tabName, container, overlay) {
  container.innerHTML = '';
  if (tabName === 'firm') renderAdminFirm(container);
  else if (tabName === 'pricing') renderAdminPricing(container);
  else if (tabName === 'wizards') renderAdminWizards(container);
  else if (tabName === 'orders') renderAdminOrders(container);
  else if (tabName === 'invoices') renderAdminInvoices(container);
  else if (tabName === 'protocols') renderAdminProtocols(container);
  else if (tabName === 'blank_protocol') renderAdminBlankProtocol(container);
  else if (tabName === 'eet') renderAdminEET(container);
  else if (tabName === 'password') renderAdminPassword(container);
}

function renderAdminFirm(container) {
  const fields = [
    ['Nazev firmy','firma'],['ICO','ico'],['DIC','dic'],
    ['Adresa','adresa'],['Telefon','telefon'],['Email','email'],
    ['Zapis v rejstriku','rejstrik'],
    ['IBAN (banka)','banka_iban'],['BIC/SWIFT','banka_bic'],
    ['Mena','mena'],['Sazba DPH (%)','dph_sazba'],
    ['URL kamery','camera_url'],
  ];

  let html = '<div style="max-width:500px;margin:0 auto;">';
  for (const [label, key] of fields) {
    html += `<div class="admin-field"><label>${label}:</label><input type="text" id="firm-${key}" value="${settings[key] || ''}"></div>`;
  }
  html += `<button class="btn btn-green" id="firm-save" style="margin-top:12px;">ULOZIT UDAJE</button></div>`;
  container.innerHTML = html;

  container.querySelector('#firm-save').onclick = async () => {
    for (const [, key] of fields) {
      let val = container.querySelector(`#firm-${key}`).value.trim();
      if (key === 'dph_sazba') val = parseInt(val) || 21;
      settings[key] = val;
    }
    await db.setKV('settings', settings);
    alert('Udaje firmy ulozeny.');
  };
}

function renderAdminPricing(container) {
  let html = '<div style="max-height:55vh;overflow-y:auto;padding:5px;">';
  html += '<h3>Priplatky a slevy</h3>';

  const extras = [
    ['Priplatek SUV/VAN/EV (Kc)', 'priplatek_suv'],
    ['Sleva bez vyvazeni', 'sleva_bez_vyvazeni'],
    ['Sleva pneu od nas', 'sleva_pneu_od_nas'],
  ];
  for (const [label, key] of extras) {
    html += `<div class="admin-field" style="display:inline-block;margin-right:20px;"><label>${label}:</label><input type="number" id="px-${key}" value="${pricing[key] || 0}" style="width:100px;"></div>`;
  }

  for (const [cenikKey, cenikTitle] of [['komplet','Kompletni prezuti 4ks'],['sada','Prezuti sada za sadu']]) {
    html += `<h3 style="margin-top:14px;">${cenikTitle}</h3>`;
    const cenikData = pricing[cenikKey] || {};
    for (const [typName, sizes] of Object.entries(cenikData)) {
      html += `<div style="color:#3498db;font-weight:700;margin:8px 0 4px;">${typName.replace(/\n/g,' / ')}</div><div>`;
      for (const [sz, price] of Object.entries(sizes)) {
        const id = `px-${cenikKey}-${typName}-${sz}`.replace(/[^a-zA-Z0-9-]/g, '_');
        html += `<span style="display:inline-block;margin-right:12px;"><label style="font-size:12px;">${sz}:</label> <input type="number" id="${id}" value="${price}" style="width:80px;"> Kc</span>`;
      }
      html += '</div>';
    }
  }

  html += `<button class="btn btn-green" id="px-save" style="margin-top:16px;">ULOZIT CENIKY</button>`;
  html += '</div>';
  container.innerHTML = html;

  container.querySelector('#px-save').onclick = async () => {
    for (const [, key] of extras) {
      pricing[key] = parseInt(container.querySelector(`#px-${key}`).value) || 0;
    }
    for (const cenikKey of ['komplet','sada']) {
      const cenikData = pricing[cenikKey] || {};
      for (const [typName, sizes] of Object.entries(cenikData)) {
        for (const sz of Object.keys(sizes)) {
          const id = `px-${cenikKey}-${typName}-${sz}`.replace(/[^a-zA-Z0-9-]/g, '_');
          const el = container.querySelector(`#${id}`);
          if (el) pricing[cenikKey][typName][sz] = parseInt(el.value) || 0;
        }
      }
    }
    await db.setKV('pricing', pricing);
    renderTiles();
    alert('Ceniky ulozeny.');
  };
}

// ---------------------------------------------------------------------------
// Admin: Vlastni wizardy (stromovy editor)
// ---------------------------------------------------------------------------
// Stav sbaleni uzlu stromu (persistuje mezi renderovani)
const _treeCollapsed = new Set();
let _wizDragState = null;

function renderAdminWizards(container) {
  let selectedWizIdx = -1;

  function render() {
    container.innerHTML = `
      <div style="display:flex;gap:16px;height:100%;">
        <div style="width:250px;flex-shrink:0;">
          <div style="font-weight:700;margin-bottom:6px;">Vlastni wizardy:</div>
          <div class="admin-svc-list" id="wiz-list" style="max-height:300px;"></div>
          <div style="margin-top:10px;display:flex;gap:6px;">
            <button class="btn btn-blue" id="wiz-add">+ Novy wizard</button>
            <button class="btn btn-red" id="wiz-del">Smazat</button>
          </div>
        </div>
        <div style="flex:1;overflow-y:auto;max-height:55vh;" id="wiz-editor">
          <div style="color:var(--text-muted);text-align:center;padding:40px;">Vyberte wizard nebo vytvorte novy</div>
        </div>
      </div>
    `;

    // Naplnit seznam
    const list = container.querySelector('#wiz-list');
    customWizards.forEach((wiz, i) => {
      const el = document.createElement('div');
      el.className = 'admin-svc-item' + (i === selectedWizIdx ? ' selected' : '');
      el.innerHTML = `<span style="font-size:16px;vertical-align:middle;display:inline-flex;align-items:center;">${iconChar(wiz.icon)}</span> ${wiz.name}`;
      el.onclick = () => { selectedWizIdx = i; render(); };
      list.appendChild(el);
    });

    // Novy wizard
    container.querySelector('#wiz-add').onclick = () => {
      customWizards.push({
        name: 'Novy wizard',
        icon: 'default',
        color: '#607D8B',
        tree: { label: 'Hlavni', children: [] }
      });
      selectedWizIdx = customWizards.length - 1;
      saveAndRender();
    };

    // Smazat
    container.querySelector('#wiz-del').onclick = () => {
      if (selectedWizIdx < 0) return;
      if (!confirm(`Smazat wizard '${customWizards[selectedWizIdx].name}'?`)) return;
      customWizards.splice(selectedWizIdx, 1);
      selectedWizIdx = -1;
      saveAndRender();
    };

    // Editor vybraneho wizardu
    if (selectedWizIdx >= 0 && selectedWizIdx < customWizards.length) {
      renderWizardEditor(container.querySelector('#wiz-editor'), customWizards[selectedWizIdx]);
    }
  }

  async function saveAndRender() {
    await db.setKV('customWizards', customWizards);
    renderTiles();
    const editor = container.querySelector('#wiz-editor');
    const scrollTop = editor ? editor.scrollTop : 0;
    render();
    requestAnimationFrame(() => {
      const editorAfter = container.querySelector('#wiz-editor');
      if (editorAfter) editorAfter.scrollTop = scrollTop;
    });
  }

  function renderWizardEditor(editorDiv, wiz) {
    editorDiv.innerHTML = '';

    // Hlavicka wizardu
    const header = document.createElement('div');
    header.style.cssText = 'margin-bottom:16px;padding:12px;background:#16213e;border-radius:8px;';
    header.innerHTML = `
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        <div class="admin-field" style="margin:0;"><label>Nazev dlazdice:</label><input type="text" id="wiz-name" value="${wiz.name}" style="width:500px;"></div>
        <div class="admin-field" style="margin:0;"><label>Cena (text na dlazdici):</label><input type="text" id="wiz-price-label" value="${wiz.priceLabel || ''}" placeholder="napr. od 800 Kc" style="width:140px;"></div>
        <div class="admin-field" style="margin:0;"><label>Barva:</label><input type="color" id="wiz-color" value="${wiz.color}" style="width:50px;height:34px;"></div>
        <div class="admin-field" style="margin:0;"><label>Velikost fontu:</label><input type="number" id="wiz-fontsize" value="${wiz.fontSize || ''}" placeholder="auto" min="7" max="20" style="width:70px;"></div>
        <div class="admin-field" style="margin:0;">
          <label>Ikona:</label>
          <input type="hidden" id="wiz-icon" value="${wiz.icon||'default'}">
          <button id="wiz-icon-btn" class="btn" style="background:#16213e;border:1px solid #444;padding:4px 10px;display:flex;align-items:center;gap:6px;">
            <span id="wiz-icon-preview" style="font-size:24px;line-height:1;display:flex;align-items:center;color:#fff;">${iconChar(wiz.icon||'default')}</span>
            <span id="wiz-icon-name" style="font-size:11px;color:#aaa;">${wiz.icon||'default'}</span>
          </button>
        </div>
        <label style="font-size:12px;color:#27ae60;cursor:pointer;display:flex;align-items:center;gap:4px;">
          <input type="checkbox" id="wiz-protocol" ${wiz.protocol?'checked':''}> Predavaci protokol
        </label>
        <label style="font-size:12px;color:#3498db;cursor:pointer;display:flex;align-items:center;gap:4px;">
          <input type="checkbox" id="wiz-signature" ${wiz.signature?'checked':''}> Podpis klienta
        </label>
        <button class="btn btn-green" id="wiz-save-header">Ulozit</button>
      </div>
    `;
    editorDiv.appendChild(header);

    header.querySelector('#wiz-icon-btn').onclick = () => {
      showIconPicker(header.querySelector('#wiz-icon').value || 'default', (key) => {
        header.querySelector('#wiz-icon').value = key;
        header.querySelector('#wiz-icon-preview').innerHTML = iconChar(key);
        header.querySelector('#wiz-icon-name').textContent = key;
      });
    };

    header.querySelector('#wiz-save-header').onclick = async () => {
      wiz.name = header.querySelector('#wiz-name').value.trim() || 'Wizard';
      wiz.priceLabel = header.querySelector('#wiz-price-label').value.trim();
      wiz.protocol = header.querySelector('#wiz-protocol').checked;
      wiz.signature = header.querySelector('#wiz-signature').checked;
      wiz.color = header.querySelector('#wiz-color').value;
      wiz.icon = header.querySelector('#wiz-icon').value;
      const fs = parseInt(header.querySelector('#wiz-fontsize').value);
      wiz.fontSize = fs > 0 ? fs : undefined;
      await saveAndRender();
    };

    // Formularova pole wizardu (zobrazi se na konci pri dokonceni)
    if (!wiz.fields) wiz.fields = [];
    const fieldsBox = document.createElement('div');
    fieldsBox.style.cssText = 'margin-bottom:16px;padding:12px;background:#1a1a3e;border-radius:8px;border:1px solid #FF9800;';
    // Zjistit max hloubku stromu
    function getMaxDepth(node, d) { if (!node.children || !node.children.length) return d; return Math.max(...node.children.map(c => getMaxDepth(c, d + 1))); }
    const maxDepth = getMaxDepth(wiz.tree, 0);
    const screenOpts = ['<option value="0"' + ((wiz.formScreen||0)===0?' selected':'') + '>Na konci (pri dokonceni)</option>'];
    for (let s = 1; s <= Math.max(maxDepth, 3); s++) {
      screenOpts.push(`<option value="${s}" ${(wiz.formScreen||0)===s?'selected':''}>${s}. obrazovka</option>`);
    }

    fieldsBox.innerHTML = `<div style="display:flex;align-items:center;gap:12px;margin-bottom:8px;flex-wrap:wrap;">
        <span style="font-weight:700;color:#FF9800;">Formular wizardu:</span>
        <label style="font-size:12px;color:var(--text-muted);">Zobrazit na:</label>
        <select id="wiz-form-screen" style="padding:4px;border-radius:4px;border:1px solid #444;background:#16213e;color:#fff;font-size:12px;">
          ${screenOpts.join('')}
        </select>
      </div>
      <div style="font-size:11px;color:var(--text-muted);margin-bottom:8px;">Pole se zobrazi na vybrane obrazovce. Data se ulozi k objednavce.</div>
      <div id="wiz-fields-list"></div>
      <button class="btn btn-blue" id="wiz-add-field" style="margin-top:8px;font-size:12px;padding:6px 14px;">+ Pridat pole</button>`;
    editorDiv.appendChild(fieldsBox);

    function renderFields() {
      const list = fieldsBox.querySelector('#wiz-fields-list');
      list.innerHTML = '';
      wiz.fields.forEach((f, i) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:6px;flex-wrap:wrap;';
        row.innerHTML = `
          <input type="text" value="${f.label || ''}" placeholder="Nazev pole" class="wf-label" style="width:150px;padding:4px;border-radius:4px;border:1px solid #444;background:#16213e;color:#fff;font-size:12px;">
          <select class="wf-type" style="padding:4px;border-radius:4px;border:1px solid #444;background:#16213e;color:#fff;font-size:12px;">
            <option value="text" ${f.type==='text'?'selected':''}>Text</option>
            <option value="number" ${f.type==='number'?'selected':''}>Cislo</option>
            <option value="tel" ${f.type==='tel'?'selected':''}>Telefon</option>
            <option value="checkbox" ${f.type==='checkbox'?'selected':''}>Checkbox</option>
          </select>
          <label style="font-size:11px;color:#aaa;cursor:pointer;display:flex;align-items:center;gap:3px;">
            <input type="checkbox" class="wf-req" ${f.required?'checked':''}>Povinne
          </label>
          <button style="background:#555;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;font-weight:700;" class="wf-up" title="Nahoru">▲</button>
          <button style="background:#555;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;font-weight:700;" class="wf-down" title="Dolu">▼</button>
          <button style="background:#e74c3c;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;font-weight:700;" class="wf-del">X</button>
        `;
        row.querySelector('.wf-label').onchange = (e) => { f.label = e.target.value; saveAndRenderQuiet(); };
        row.querySelector('.wf-type').onchange = (e) => { f.type = e.target.value; saveAndRenderQuiet(); };
        row.querySelector('.wf-req').onchange = (e) => { f.required = e.target.checked; saveAndRenderQuiet(); };
        row.querySelector('.wf-up').onclick = () => { if (i > 0) { [wiz.fields[i-1], wiz.fields[i]] = [wiz.fields[i], wiz.fields[i-1]]; saveFields(); } };
        row.querySelector('.wf-down').onclick = () => { if (i < wiz.fields.length-1) { [wiz.fields[i], wiz.fields[i+1]] = [wiz.fields[i+1], wiz.fields[i]]; saveFields(); } };
        row.querySelector('.wf-del').onclick = () => { wiz.fields.splice(i, 1); saveFields(); };
        list.appendChild(row);
      });
    }

    async function saveFields() {
      await db.setKV('customWizards', customWizards);
      renderFields();
    }

    fieldsBox.querySelector('#wiz-form-screen').onchange = async (e) => {
      wiz.formScreen = parseInt(e.target.value) || 0;
      await db.setKV('customWizards', customWizards);
    };

    fieldsBox.querySelector('#wiz-add-field').onclick = () => {
      wiz.fields.push({ label: '', type: 'text', required: false });
      saveFields();
    };

    renderFields();

    // Pre-kroky editor
    if (!wiz.preSteps) wiz.preSteps = [];
    const psBox = document.createElement('div');
    psBox.style.cssText = 'margin-bottom:16px;padding:12px;background:#1a3a1a;border-radius:8px;border:1px solid #27ae60;';
    editorDiv.appendChild(psBox);

    function renderPreSteps() {
      psBox.innerHTML = '';
      const hdr = document.createElement('div');
      hdr.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;';
      const title = document.createElement('span');
      title.style.cssText = 'font-weight:700;color:#27ae60;';
      title.textContent = 'Pre-kroky (otazky zobrazene pred stromem):';
      const addPsBtn = document.createElement('button');
      addPsBtn.className = 'btn btn-green';
      addPsBtn.style.cssText = 'font-size:12px;padding:4px 12px;';
      addPsBtn.textContent = '+ Pridat pre-krok';
      addPsBtn.onclick = () => {
        wiz.preSteps.push({ label: 'Nova otazka', options: [{ label: 'Moznost 1', price: 0, color: '#27ae60' }, { label: 'Moznost 2', price: 0, color: '#e74c3c' }] });
        renderPreSteps();
        saveAndRenderQuiet();
      };
      hdr.appendChild(title);
      hdr.appendChild(addPsBtn);
      psBox.appendChild(hdr);

      if (!wiz.preSteps.length) {
        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:12px;color:var(--text-muted);';
        hint.textContent = 'Zadne pre-kroky. Wizard zacina rovnou stromem.';
        psBox.appendChild(hint);
        return;
      }

      wiz.preSteps.forEach((step, si) => {
        const stepDiv = document.createElement('div');
        stepDiv.style.cssText = 'margin-bottom:10px;padding:8px;background:#16213e;border-radius:6px;border:1px solid #444;';

        const stepHdr = document.createElement('div');
        stepHdr.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;';

        const labelIn = document.createElement('input');
        labelIn.type = 'text';
        labelIn.value = step.label || '';
        labelIn.placeholder = 'Nazev otazky (napr. Pneu od nas?)';
        labelIn.style.cssText = 'flex:1;min-width:180px;padding:4px 8px;border-radius:4px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:13px;font-weight:700;';
        labelIn.onchange = () => { step.label = labelIn.value; saveAndRenderQuiet(); };

        const delStepBtn = document.createElement('button');
        delStepBtn.style.cssText = 'background:#e74c3c;border:none;color:#fff;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;font-weight:700;';
        delStepBtn.textContent = 'Smazat pre-krok';
        delStepBtn.onclick = () => { wiz.preSteps.splice(si, 1); renderPreSteps(); saveAndRenderQuiet(); };

        stepHdr.appendChild(labelIn);
        stepHdr.appendChild(delStepBtn);
        stepDiv.appendChild(stepHdr);

        const optList = document.createElement('div');
        optList.style.cssText = 'margin-left:12px;';

        (step.options || []).forEach((opt, oi) => {
          const optRow = document.createElement('div');
          optRow.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:5px;flex-wrap:wrap;';

          const optLabel = document.createElement('input');
          optLabel.type = 'text';
          optLabel.value = opt.label || '';
          optLabel.placeholder = 'Nazev moznosti';
          optLabel.style.cssText = 'width:150px;padding:4px 6px;border-radius:4px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:12px;';
          optLabel.onchange = () => { opt.label = optLabel.value; saveAndRenderQuiet(); };

          const optPrice = document.createElement('input');
          optPrice.type = 'number';
          optPrice.value = opt.price || 0;
          optPrice.title = 'Cena (zaporná = sleva)';
          optPrice.style.cssText = 'width:80px;padding:4px 6px;border-radius:4px;border:1px solid #444;background:#1a1a2e;color:#fff;font-size:12px;';
          optPrice.onchange = () => { opt.price = parseInt(optPrice.value) || 0; saveAndRenderQuiet(); };

          const priceLbl = document.createElement('span');
          priceLbl.style.cssText = 'font-size:11px;color:#888;';
          priceLbl.textContent = 'Kc';

          const optColor = document.createElement('input');
          optColor.type = 'color';
          optColor.value = opt.color || '#27ae60';
          optColor.style.cssText = 'width:36px;height:28px;border:none;cursor:pointer;background:none;';
          optColor.onchange = () => { opt.color = optColor.value; saveAndRenderQuiet(); };

          const delOptBtn = document.createElement('button');
          delOptBtn.style.cssText = 'background:#e74c3c;border:none;color:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;font-weight:700;';
          delOptBtn.textContent = 'X';
          delOptBtn.onclick = () => { step.options.splice(oi, 1); renderPreSteps(); saveAndRenderQuiet(); };

          optRow.appendChild(optLabel);
          optRow.appendChild(optPrice);
          optRow.appendChild(priceLbl);
          optRow.appendChild(optColor);
          optRow.appendChild(delOptBtn);
          optList.appendChild(optRow);
        });

        const addOptBtn = document.createElement('button');
        addOptBtn.style.cssText = 'background:#3498db;border:none;color:#fff;border-radius:4px;padding:4px 10px;cursor:pointer;font-size:12px;margin-top:4px;';
        addOptBtn.textContent = '+ Pridat moznost';
        addOptBtn.onclick = () => {
          if (!step.options) step.options = [];
          step.options.push({ label: 'Nova moznost', price: 0, color: '#3498db' });
          renderPreSteps();
          saveAndRenderQuiet();
        };
        optList.appendChild(addOptBtn);
        stepDiv.appendChild(optList);
        psBox.appendChild(stepDiv);
      });
    }
    renderPreSteps();

    // Strom - root je neviditelny, rovnou zobrazime prvni uroven
    const treeTitle = document.createElement('div');
    treeTitle.style.cssText = 'font-weight:700;margin-bottom:4px;';
    treeTitle.textContent = '1. obrazovka (po kliknuti na dlazdici):';
    editorDiv.appendChild(treeTitle);

    const treeHint = document.createElement('div');
    treeHint.style.cssText = 'font-size:12px;color:var(--text-muted);margin-bottom:10px;';
    treeHint.textContent = 'Kazda polozka = dlazdice. Pokud ma poduzly → otevre dalsi obrazovku. Pokud nema → prida cenu do kosiku.';
    editorDiv.appendChild(treeHint);

    // Tlacitko pridat na prvni uroven
    const addRootBtn = document.createElement('button');
    addRootBtn.className = 'btn btn-blue';
    addRootBtn.style.cssText = 'margin-bottom:12px;';
    addRootBtn.textContent = '+ Pridat dlazdici na 1. obrazovku';
    addRootBtn.onclick = () => {
      if (!wiz.tree.children) wiz.tree.children = [];
      wiz.tree.children.push({ label: '', price: 0, icon: '', color: '#2196F3', children: [] });
      saveAndRender();
    };
    editorDiv.appendChild(addRootBtn);

    // Tlacitka rozbalit/sbalit vse
    const expandBtns = document.createElement('div');
    expandBtns.style.cssText = 'margin-bottom:8px;display:flex;gap:8px;';
    expandBtns.innerHTML = `
      <button class="btn" style="background:#555;font-size:12px;padding:4px 10px;">▼ Rozbalit vše</button>
      <button class="btn" style="background:#555;font-size:12px;padding:4px 10px;">▶ Sbalit vše</button>
    `;
    expandBtns.children[0].onclick = () => {
      _treeCollapsed.clear();
      if (!_treeCollapsed._initialized) _treeCollapsed._initialized = new Set();
      function markAllInitialized(node, wizName, level) {
        if (node.children) {
          node.children.forEach((child, i) => {
            _treeCollapsed._initialized.add(`${wizName}_${i}_${level}_${child.label}`);
            markAllInitialized(child, wizName, level + 1);
          });
        }
      }
      markAllInitialized(wiz.tree, wiz.name, 1);
      renderWizardEditor(editorDiv, wiz);
    };
    expandBtns.children[1].onclick = () => {
      if (_treeCollapsed._initialized) _treeCollapsed._initialized.clear();
      renderWizardEditor(editorDiv, wiz);
    };
    editorDiv.appendChild(expandBtns);

    const treeDiv = document.createElement('div');
    treeDiv.className = 'tree-builder';
    editorDiv.appendChild(treeDiv);

    // Defaultne sbalit vsechny uzly s detmi (pokud jeste nemaji stav)
    function collapseAll(node, wizName, parentIdx, level) {
      if (node.children && node.children.length) {
        node.children.forEach((child, i) => {
          if (child.children && child.children.length) {
            const nodeId = `${wizName}_${i}_${level}_${child.label}`;
            if (!_treeCollapsed._initialized || !_treeCollapsed._initialized.has(nodeId)) {
              _treeCollapsed.add(nodeId);
            }
            collapseAll(child, wizName, i, level + 1);
          }
        });
      }
    }
    if (!_treeCollapsed._initialized) _treeCollapsed._initialized = new Set();
    collapseAll(wiz.tree, wiz.name, 0, 1);

    // Rovnou zobrazime deti korenoveho uzlu
    if (wiz.tree.children && wiz.tree.children.length) {
      wiz.tree.children.forEach((child, i) => {
        renderTreeNode(treeDiv, child, wiz.tree, i, wiz, 1);
      });
    }
  }

  function renderTreeNode(parentEl, node, parentNode, parentChildIdx, wiz, level) {
    const div = document.createElement('div');
    div.className = 'tree-node';
    div.style.borderLeftColor = node.color || '#2196F3';

    const hasChildren = node.children && node.children.length > 0;
    const levelLabel = level || 1;
    const typeHint = hasChildren ? `→ otevre ${levelLabel+1}. obrazovku` : (node.price ? `→ prida ${node.price} Kc do kosiku` : '→ koncovy uzel');
    const nodeId = `${wiz.name}_${parentChildIdx}_${levelLabel}_${node.label}`;
    const isCollapsed = _treeCollapsed.has(nodeId);
    const toggleIcon = hasChildren ? (isCollapsed ? '▶' : '▼') : '•';
    const childCount = hasChildren ? ` (${node.children.length})` : '';

    div.innerHTML = `
      <div class="tree-node-header">
        <span class="drag-handle" draggable="true" style="cursor:grab;color:#555;font-size:16px;user-select:none;padding:0 4px;flex-shrink:0;" title="Pretahnout pro presunuti v ramci stejne urovne">⠿</span>
        <span class="node-toggle" style="font-size:12px;cursor:${hasChildren?'pointer':'default'};min-width:16px;user-select:none;color:${hasChildren?'#fff':'#555'};" title="${hasChildren?'Rozbalit/sbalit':''}">${toggleIcon}</span>
        <span style="font-size:10px;color:#888;min-width:20px;">${levelLabel}.</span>
        <input type="text" value="${node.label || ''}" placeholder="Nazev dlazdice" class="node-label" style="width:350px;min-width:350px;">
        <input type="number" value="${node.price || 0}" placeholder="Cena" class="node-price" style="width:80px;" title="Cena pri kliknuti (scita se)">
        <span style="font-size:11px;color:var(--text-muted);">Kc</span>
        <input type="hidden" class="node-icon-val" value="${node.icon||''}">
        <button class="node-icon-btn" style="background:#16213e;border:1px solid #444;border-radius:6px;padding:3px 7px;cursor:pointer;display:inline-flex;align-items:center;gap:4px;color:#fff;" title="Vybrat ikonu">
          <span class="node-icon-preview" style="font-size:18px;line-height:1;display:flex;align-items:center;">${node.icon ? iconChar(node.icon) : '<span style=\'color:#555;\'>—</span>'}</span>
        </button>
        <input type="color" value="${node.color || '#2196F3'}" class="node-color" style="width:36px;height:30px;">
        <input type="number" value="${node.fontSize || ''}" placeholder="px" class="node-fontsize" min="7" max="20" style="width:46px;" title="Velikost fontu (prazdne = auto)">
        <label style="font-size:11px;color:#f39c12;cursor:pointer;display:flex;align-items:center;gap:3px;" title="Po kliknuti ukonci wizard a prida do kosiku">
          <input type="checkbox" class="node-final" ${node.final?'checked':''}> Koncove
        </label>
        <label style="font-size:11px;color:#e74c3c;cursor:pointer;display:flex;align-items:center;gap:3px;" title="Cena je v procentech (sleva z kosiku)">
          <input type="checkbox" class="node-percent" ${node.percent?'checked':''}> %
        </label>
        <label style="font-size:11px;color:#1abc9c;cursor:pointer;display:flex;align-items:center;gap:3px;" title="Pta se na mnozstvi a vynasobi cenu">
          <input type="checkbox" class="node-multiply" ${node.multiply?'checked':''}> Mnozstvi
        </label>
        ${node.multiply ? `<input type="text" value="${node.unit || 'ks'}" placeholder="Jednotka" class="node-unit" style="width:40px;" title="napr. ks, g, ml">` : ''}
        <div class="tree-node-actions">
          <button style="background:#555;" class="node-up" title="Posunout nahoru">▲</button>
          <button style="background:#555;" class="node-down" title="Posunout dolu">▼</button>
          <button style="background:#2196F3;" class="node-add-child" title="Pridat podmoznost (dalsi obrazovka)">+ Poduzl</button>
          <button style="background:#e74c3c;" class="node-remove" title="Smazat">X</button>
        </div>
        <span style="font-size:10px;color:#888;font-style:italic;">${typeHint}${node.final ? ' | KONCI wizard' : ''}${childCount}</span>
      </div>
    `;

    // Toggle rozbalit/sbalit
    const toggleEl = div.querySelector('.node-toggle');
    if (hasChildren) {
      toggleEl.onclick = () => {
        if (!_treeCollapsed._initialized) _treeCollapsed._initialized = new Set();
        _treeCollapsed._initialized.add(nodeId);
        if (_treeCollapsed.has(nodeId)) {
          _treeCollapsed.delete(nodeId);
        } else {
          _treeCollapsed.add(nodeId);
        }
        saveAndRender();
      };
    }

    // Auto-save pri zmene
    const labelInput = div.querySelector('.node-label');
    const priceInput = div.querySelector('.node-price');
    const iconValInput = div.querySelector('.node-icon-val');
    const iconBtn = div.querySelector('.node-icon-btn');
    const colorInput = div.querySelector('.node-color');
    const fontsizeInput = div.querySelector('.node-fontsize');

    function syncNode() {
      node.label = labelInput.value;
      node.price = parseInt(priceInput.value) || 0;
      node.icon = iconValInput.value || '';
      node.color = colorInput.value;
      const fs = parseInt(fontsizeInput.value);
      node.fontSize = fs > 0 ? fs : undefined;
    }

    if (iconBtn) {
      iconBtn.onclick = () => {
        showIconPicker(iconValInput.value || 'default', (key) => {
          iconValInput.value = key;
          node.icon = key;
          iconBtn.querySelector('.node-icon-preview').innerHTML = iconChar(key);
          saveAndRenderQuiet();
        });
      };
    }

    const finalCheck = div.querySelector('.node-final');

    labelInput.onchange = () => { syncNode(); saveAndRenderQuiet(); };
    priceInput.onchange = () => { syncNode(); saveAndRenderQuiet(); };
    colorInput.onchange = () => { syncNode(); saveAndRenderQuiet(); };
    fontsizeInput.onchange = () => { syncNode(); saveAndRenderQuiet(); };
    finalCheck.onchange = () => { node.final = finalCheck.checked; saveAndRender(); };
    const percentCheck = div.querySelector('.node-percent');
    percentCheck.onchange = () => { node.percent = percentCheck.checked; saveAndRender(); };
    const multiplyCheck = div.querySelector('.node-multiply');
    multiplyCheck.onchange = () => { node.multiply = multiplyCheck.checked; if (!node.unit) node.unit = 'ks'; saveAndRender(); };
    const unitInput = div.querySelector('.node-unit');
    if (unitInput) unitInput.onchange = () => { node.unit = unitInput.value.trim() || 'ks'; saveAndRenderQuiet(); };

    // Drag & drop pro presun uzlu v ramci stejne urovne
    const dragHandle = div.querySelector('.drag-handle');
    dragHandle.addEventListener('dragstart', (e) => {
      _wizDragState = { node, parentNode, idx: parentChildIdx };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(parentChildIdx));
      e.stopPropagation();
      setTimeout(() => { div.style.opacity = '0.4'; }, 0);
    });
    dragHandle.addEventListener('dragend', () => {
      div.style.opacity = '';
      _wizDragState = null;
    });

    const nodeHeader = div.querySelector('.tree-node-header');
    nodeHeader.addEventListener('dragover', (e) => {
      if (!_wizDragState || _wizDragState.parentNode !== parentNode || _wizDragState.idx === parentChildIdx) return;
      e.preventDefault();
      e.stopPropagation();
      nodeHeader.style.outline = '2px dashed #f39c12';
    });
    nodeHeader.addEventListener('dragleave', (e) => {
      if (!nodeHeader.contains(e.relatedTarget)) nodeHeader.style.outline = '';
    });
    nodeHeader.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      nodeHeader.style.outline = '';
      if (!_wizDragState || _wizDragState.parentNode !== parentNode) return;
      const fromIdx = _wizDragState.idx;
      const toIdx = parentChildIdx;
      _wizDragState = null;
      if (fromIdx === toIdx) return;
      const arr = parentNode.children;
      const [moved] = arr.splice(fromIdx, 1);
      arr.splice(toIdx, 0, moved);
      saveAndRender();
    });

    // Posun nahoru/dolu
    div.querySelector('.node-up').onclick = () => {
      if (!parentNode || !parentNode.children || parentChildIdx <= 0) return;
      const arr = parentNode.children;
      [arr[parentChildIdx - 1], arr[parentChildIdx]] = [arr[parentChildIdx], arr[parentChildIdx - 1]];
      saveAndRender();
    };
    div.querySelector('.node-down').onclick = () => {
      if (!parentNode || !parentNode.children || parentChildIdx >= parentNode.children.length - 1) return;
      const arr = parentNode.children;
      [arr[parentChildIdx], arr[parentChildIdx + 1]] = [arr[parentChildIdx + 1], arr[parentChildIdx]];
      saveAndRender();
    };

    // Pridat potomka
    div.querySelector('.node-add-child').onclick = () => {
      if (!node.children) node.children = [];
      node.children.push({ label: '', price: 0, icon: '', color: '#2196F3', children: [] });
      saveAndRender();
    };

    // Smazat
    div.querySelector('.node-remove').onclick = () => {
      if (parentNode && parentNode.children) {
        parentNode.children.splice(parentChildIdx, 1);
        saveAndRender();
      }
    };

    parentEl.appendChild(div);

    // Deti — jen pokud neni sbaleny
    if (node.children && node.children.length && !isCollapsed) {
      const childrenDiv = document.createElement('div');
      childrenDiv.className = 'tree-children';
      div.appendChild(childrenDiv);
      node.children.forEach((child, i) => {
        renderTreeNode(childrenDiv, child, node, i, wiz, (level || 1) + 1);
      });
    }
  }

  async function saveAndRenderQuiet() {
    await db.setKV('customWizards', customWizards);
    renderTiles();
  }

  render();
}

async function renderAdminOrders(container) {
  const orders = await db.getOrders();
  container.innerHTML = `
    <div style="margin-bottom:10px;">
      <input type="text" id="orders-filter" placeholder="Hledat SPZ..." style="padding:8px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;font-size:14px;width:200px;">
    </div>
    <div style="max-height:55vh;overflow-y:auto;">
      <table class="orders-table">
        <thead><tr><th>Datum</th><th>SPZ</th><th>Sluzby</th><th>Celkem</th><th>Faktura</th><th>Stav</th></tr></thead>
        <tbody id="orders-tbody"></tbody>
      </table>
    </div>
    <div id="order-detail" style="margin-top:12px;padding:10px;background:#16213e;border-radius:8px;color:var(--text-muted);font-size:12px;">Kliknete na zakazku pro detail</div>
  `;
  function renderOrders(filter) {
    const tbody = container.querySelector('#orders-tbody');
    tbody.innerHTML = '';
    const ft = (filter || '').toUpperCase();
    for (const o of orders) {
      if (ft && !(o.spz || '').toUpperCase().includes(ft)) continue;
      const polStr = (o.polozky || []).map(p => `${p.name} x${p.qty}`).join(', ');
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${o.datum||''}</td><td>${o.spz||''}</td><td>${polStr}</td><td>${o.celkem||0} Kc</td><td>${o.faktura||'-'}</td><td>${o.stav||''}</td>`;
      tr.onclick = () => {
        const lines = [`Datum: ${o.datum}  SPZ: ${o.spz}  Faktura: ${o.faktura||'-'}  Stav: ${o.stav}`,
          `Celkem: ${o.celkem} Kc`, 'Polozky:'];
        for (const p of (o.polozky||[])) {
          lines.push(`  - ${p.name} x${p.qty} @ ${p.price} Kc = ${p.price*p.qty} Kc`);
        }
        const det = container.querySelector('#order-detail');
        det.textContent = lines.join('\n');
        det.style.whiteSpace = 'pre-wrap';
        det.style.color = '#fff';
      };
      tbody.appendChild(tr);
    }
  }
  renderOrders('');
  container.querySelector('#orders-filter').oninput = e => renderOrders(e.target.value);
}

async function renderAdminInvoices(container) {
  const ids = await db.getAllInvoiceIds();
  if (!ids.length) {
    container.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:20px;">Zadne faktury</p>';
    return;
  }

  // Tlacitko nahrat vse na Drive
  const uploadBtn = document.createElement('button');
  uploadBtn.className = 'btn btn-green';
  uploadBtn.style.cssText = 'margin-bottom:12px;font-size:14px;padding:10px 20px;';
  uploadBtn.textContent = `NAHRAT VSE NA DRIVE (${ids.length})`;
  // Zjistit ktere uz byly nahrane
  const uploaded = JSON.parse(localStorage.getItem('drive_uploaded_invoices') || '[]');
  const remaining = ids.filter(id => !uploaded.includes(id));
  uploadBtn.textContent = remaining.length
    ? `NAHRAT NA DRIVE (${remaining.length} z ${ids.length})`
    : `VSE NAHRANO (${ids.length})`;
  if (!remaining.length) uploadBtn.style.background = '#607D8B';

  uploadBtn.onclick = async () => {
    uploadBtn.disabled = true;
    // Wake Lock - zabranit uspani tabletu
    let wakeLock = null;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch(e) {}

    const toUpload = ids.filter(id => !JSON.parse(localStorage.getItem('drive_uploaded_invoices') || '[]').includes(id));
    let ok = 0, fail = 0;
    for (const id of toUpload) {
      uploadBtn.textContent = `Nahravam ${ok + fail + 1}/${toUpload.length}...`;
      const rec = await db.getInvoice(id);
      if (rec && rec.blob) {
        const success = await uploadToDrive(rec.blob, id, 'faktura');
        if (success) {
          ok++;
          const list = JSON.parse(localStorage.getItem('drive_uploaded_invoices') || '[]');
          list.push(id);
          localStorage.setItem('drive_uploaded_invoices', JSON.stringify(list));
        } else { fail++; }
      } else { fail++; }
    }

    if (wakeLock) try { wakeLock.release(); } catch(e) {}
    uploadBtn.textContent = `HOTOVO: ${ok} nahrano, ${fail} chyb`;
    setTimeout(() => {
      const rem = ids.filter(id => !JSON.parse(localStorage.getItem('drive_uploaded_invoices') || '[]').includes(id));
      uploadBtn.textContent = rem.length ? `NAHRAT NA DRIVE (${rem.length} z ${ids.length})` : `VSE NAHRANO (${ids.length})`;
      uploadBtn.style.background = rem.length ? '#27ae60' : '#607D8B';
      uploadBtn.disabled = false;
    }, 3000);
  };
  container.appendChild(uploadBtn);

  const list = document.createElement('div');
  list.style.maxHeight = '55vh';
  list.style.overflowY = 'auto';
  for (const id of ids.reverse()) {
    const btn = document.createElement('div');
    btn.className = 'cart-item';
    btn.innerHTML = `<span class="cart-item-name">${id}</span><span class="cart-item-price">PDF</span>`;
    btn.onclick = async () => {
      const rec = await db.getInvoice(id);
      if (rec && rec.blob) {
        const url = URL.createObjectURL(rec.blob);
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      }
    };
    list.appendChild(btn);
  }
  container.appendChild(list);
}

async function renderAdminProtocols(container) {
  const ids = await db.getAllProtocolIds();
  if (!ids.length) {
    container.innerHTML = '<p style="text-align:center;color:var(--text-muted);padding:20px;">Zadne protokoly</p>';
    return;
  }

  // Tlacitko nahrat vse na Drive
  const uploaded = JSON.parse(localStorage.getItem('drive_uploaded_protocols') || '[]');
  const remaining = ids.filter(id => !uploaded.includes(id));
  const uploadBtn = document.createElement('button');
  uploadBtn.className = 'btn btn-green';
  uploadBtn.style.cssText = 'margin-bottom:12px;font-size:14px;padding:10px 20px;';
  uploadBtn.textContent = remaining.length
    ? `NAHRAT NA DRIVE (${remaining.length} z ${ids.length})`
    : `VSE NAHRANO (${ids.length})`;
  if (!remaining.length) uploadBtn.style.background = '#607D8B';

  uploadBtn.onclick = async () => {
    uploadBtn.disabled = true;
    let wakeLock = null;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch(e) {}

    const toUpload = ids.filter(id => !JSON.parse(localStorage.getItem('drive_uploaded_protocols') || '[]').includes(id));
    let ok = 0, fail = 0;
    for (const id of toUpload) {
      uploadBtn.textContent = `Nahravam ${ok + fail + 1}/${toUpload.length}...`;
      const rec = await db.getProtocol(id);
      if (rec && rec.blob) {
        const success = await uploadToDrive(rec.blob, id, 'protokol');
        if (success) {
          ok++;
          const list = JSON.parse(localStorage.getItem('drive_uploaded_protocols') || '[]');
          list.push(id);
          localStorage.setItem('drive_uploaded_protocols', JSON.stringify(list));
        } else { fail++; }
      } else { fail++; }
    }

    if (wakeLock) try { wakeLock.release(); } catch(e) {}
    uploadBtn.textContent = `HOTOVO: ${ok} nahrano, ${fail} chyb`;
    setTimeout(() => {
      const rem = ids.filter(id => !JSON.parse(localStorage.getItem('drive_uploaded_protocols') || '[]').includes(id));
      uploadBtn.textContent = rem.length ? `NAHRAT NA DRIVE (${rem.length} z ${ids.length})` : `VSE NAHRANO (${ids.length})`;
      uploadBtn.style.background = rem.length ? '#27ae60' : '#607D8B';
      uploadBtn.disabled = false;
    }, 3000);
  };
  container.appendChild(uploadBtn);

  const list = document.createElement('div');
  list.style.maxHeight = '55vh';
  list.style.overflowY = 'auto';
  for (const id of ids.reverse()) {
    const btn = document.createElement('div');
    btn.className = 'cart-item';
    btn.innerHTML = `<span class="cart-item-name">${id}</span><span class="cart-item-price">PDF</span>`;
    btn.onclick = async () => {
      const rec = await db.getProtocol(id);
      if (rec && rec.blob) {
        const url = URL.createObjectURL(rec.blob);
        window.open(url, '_blank');
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      }
    };
    list.appendChild(btn);
  }
  container.appendChild(list);
}

function renderAdminBlankProtocol(container) {
  container.innerHTML = `
    <h3 style="margin-bottom:16px;">Tisk prazdneho predavaciho protokolu</h3>
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
      <label style="font-size:14px;">Pocet kopii:</label>
      <button class="btn btn-red" id="bp-minus" style="width:40px;height:40px;font-size:20px;border-radius:50%;">−</button>
      <input type="number" id="bp-copies" value="1" min="1" max="50"
        style="width:70px;text-align:center;font-size:20px;font-weight:700;padding:8px;border-radius:6px;border:1px solid #444;background:#16213e;color:#fff;">
      <button class="btn btn-green" id="bp-plus" style="width:40px;height:40px;font-size:20px;border-radius:50%;">+</button>
    </div>
    <button class="btn btn-green" id="bp-print" style="font-size:16px;padding:12px 30px;">VYTISKNOUT</button>
  `;

  const copiesInput = container.querySelector('#bp-copies');
  container.querySelector('#bp-minus').onclick = () => { copiesInput.value = Math.max(1, (parseInt(copiesInput.value) || 1) - 1); };
  container.querySelector('#bp-plus').onclick = () => { copiesInput.value = (parseInt(copiesInput.value) || 1) + 1; };

  container.querySelector('#bp-print').onclick = async () => {
    const copies = Math.max(1, parseInt(copiesInput.value) || 1);
    const s = settings;
    const doc = createPDF();

    for (let c = 0; c < copies; c++) {
      if (c > 0) doc.addPage();

      const today = todayStr();

      // Hlavicka
      doc.setFont(undefined, 'bold');
      doc.setFontSize(18);
      doc.text('PŘEDÁVACÍ PROTOKOL', 14, 20);
      doc.setFont(undefined, 'normal');
      doc.setFontSize(11);
      doc.text('Uskladnění kol / pneu', 14, 28);
      doc.setFontSize(10);
      doc.text(`Datum: ${today}`, 14, 36);

      let y = 50;

      // Provozovatel
      doc.setFont(undefined, 'bold');
      doc.setFontSize(11);
      doc.text('Provozovatel:', 14, y);
      doc.setFont(undefined, 'normal');
      doc.setFontSize(10);
      y += 7;
      doc.text(s.firma || '', 14, y); y += 6;
      doc.text(`IČO: ${s.ico || ''}  DIČ: ${s.dic || ''}`, 14, y); y += 6;
      doc.text(s.adresa || '', 14, y); y += 6;
      doc.text(`Tel: ${s.telefon || ''}  Email: ${s.email || ''}`, 14, y); y += 14;

      // Zakaznik — prazdne radky k vyplneni
      doc.setFont(undefined, 'bold');
      doc.setFontSize(11);
      doc.text('Zákazník:', 14, y);
      doc.setFont(undefined, 'normal');
      doc.setFontSize(10);
      y += 8;
      const custFields = ['Jméno a příjmení', 'Adresa', 'Telefon', 'Email', 'SPZ'];
      for (const label of custFields) {
        doc.text(`${label}:`, 14, y);
        doc.line(55, y, 196, y);
        y += 8;
      }
      y += 6;

      // Predmet uskladneni
      doc.setFont(undefined, 'bold');
      doc.setFontSize(11);
      doc.text('Předmět uskladnění:', 14, y);
      doc.setFont(undefined, 'normal');
      doc.setFontSize(10);
      y += 8;
      const descFields = ['Pneumatiky (rozměr, značka)', 'Disky (typ)', 'Stav (hloubka vzorku)', 'Počet kusů', 'Poznámka'];
      for (const label of descFields) {
        doc.text(`${label}:`, 14, y);
        doc.line(70, y, 196, y);
        y += 8;
      }
      y += 8;

      // Cenik — prazdna tabulka
      doc.setFont(undefined, 'bold');
      doc.setFontSize(11);
      doc.text('Ceník:', 14, y);
      y += 8;

      doc.setFillColor(52, 73, 94);
      doc.setTextColor(255, 255, 255);
      doc.setFontSize(10);
      doc.rect(14, y, 182, 8, 'F');
      doc.text('#', 17, y + 6);
      doc.text('Popis', 25, y + 6);
      doc.text('Cena', 172, y + 6);
      y += 10;

      doc.setTextColor(0, 0, 0);
      doc.setFont(undefined, 'normal');
      for (let r = 0; r < 5; r++) {
        doc.text(String(r + 1), 17, y + 5);
        doc.rect(14, y, 182, 7);
        y += 7;
      }

      y += 5;
      doc.setFont(undefined, 'bold');
      doc.setFontSize(11);
      doc.text('Celkem:', 140, y);
      doc.line(160, y, 196, y);
      y += 14;

      // Podpisy
      doc.setFont(undefined, 'normal');
      doc.setFontSize(10);
      doc.text('Předávající (zákazník):', 14, y);
      doc.text('Přebírající (servis):', 110, y);
      y += 30;
      doc.line(14, y, 85, y);
      doc.line(110, y, 196, y);
      y += 5;
      doc.setFontSize(9);
      doc.text('Podpis', 45, y, { align: 'center' });
      doc.text('Podpis', 150, y, { align: 'center' });

      // Paticka
      doc.setFont(undefined, 'italic');
      doc.setFontSize(8);
      doc.text(`${s.firma || ''} | ${s.adresa || ''} | Tel: ${s.telefon || ''}`, 105, 285, { align: 'center' });
    }

    // Otevrit PDF
    const pdfBlob = doc.output('blob');
    const url = URL.createObjectURL(pdfBlob);
    const win = window.open(url, '_blank');
    if (win) { win.onload = () => { win.print(); }; }
  };
}

function renderAdminPassword(container) {
  container.innerHTML = `
    <div style="max-width:350px;margin:0 auto;text-align:center;">
      <h3>Zmena hesla administrace</h3>
      <div class="admin-field"><label>Nove heslo:</label><input type="password" id="pw1"></div>
      <div class="admin-field"><label>Zopakujte heslo:</label><input type="password" id="pw2"></div>
      <button class="btn btn-red" id="pw-save">ZMENIT HESLO</button>
    </div>
  `;
  container.querySelector('#pw-save').onclick = async () => {
    const p1 = container.querySelector('#pw1').value;
    const p2 = container.querySelector('#pw2').value;
    if (!p1) { alert('Heslo nesmi byt prazdne!'); return; }
    if (p1 !== p2) { alert('Hesla se neshoduji!'); return; }
    settings.admin_password_hash = await hashPassword(p1);
    await db.setKV('settings', settings);
    alert('Heslo zmeneno.');
  };
}

// ---------------------------------------------------------------------------
// Kamera (pro tablet)
// ---------------------------------------------------------------------------
async function capturePhoto() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    const video = document.createElement('video');
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    await video.play();

    const div = document.createElement('div');
    div.style.textAlign = 'center';
    div.innerHTML = `
      <h2>FOTKA SPZ</h2>
      <div id="cam-video-wrap" style="margin:10px auto;max-width:640px;"></div>
      <div style="margin-top:12px;">
        <button class="btn btn-green" id="cam-snap" style="font-size:16px;padding:12px 30px;">VYFOTIT</button>
        <button class="btn btn-red" id="cam-cancel" style="font-size:14px;padding:10px 20px;margin-left:10px;">ZRUSIT</button>
      </div>
    `;

    const { overlay } = openModal(div);
    div.querySelector('#cam-video-wrap').appendChild(video);
    video.style.width = '100%';
    video.style.borderRadius = '8px';

    div.querySelector('#cam-cancel').onclick = () => {
      stream.getTracks().forEach(t => t.stop());
      overlay.remove();
    };

    div.querySelector('#cam-snap').onclick = () => {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0);
      photoDataUrl = canvas.toDataURL('image/jpeg', 0.85);
      stream.getTracks().forEach(t => t.stop());
      overlay.remove();

      // Zobrazit thumbnail
      const photoArea = document.getElementById('photo-area');
      photoArea.innerHTML = `<img src="${photoDataUrl}" onclick="showFullPhoto()"><div id="photo-status">Foto ulozeno (klik pro zvetseni)</div>`;
    };
  } catch (err) {
    alert('Kamera neni dostupna: ' + err.message);
  }
}

function showFullPhoto() {
  if (!photoDataUrl) return;
  const div = document.createElement('div');
  div.style.textAlign = 'center';
  div.innerHTML = `<h2>Fotka SPZ</h2><img src="${photoDataUrl}" style="max-width:90vw;max-height:70vh;border-radius:8px;">`;
  if (currentSpz) div.innerHTML += `<div style="font-size:20px;font-weight:700;color:var(--accent-yellow);margin-top:10px;">SPZ: ${currentSpz}</div>`;
  openModal(div);
}

// ---------------------------------------------------------------------------
// Inicializace
// ---------------------------------------------------------------------------
async function init() {
  await db.open();

  // Nacist konfiguraci:
  // 1) Pokud IndexedDB obsahuje data, pouzit je (lokalni zmeny maji prednost)
  // 2) Pokud IndexedDB je prazdna (prvni spusteni), stahnout config.json z GitHubu
  // 3) Pokud neni ani GitHub, pouzit vychozi defaulty
  const cachedServices = await db.getKV('services');
  let configLoaded = false;
  var sharedPins = [];
  if (cachedServices) {
    // IndexedDB ma data — pouzit je
    services = cachedServices;
    settings = await db.getKV('settings', DEFAULT_SETTINGS);
    pricing  = await db.getKV('pricing', DEFAULT_PRICING);
    customWizards = await db.getKV('customWizards', []);
    customSvgIcons = await db.getKV('customSvgIcons', {});
    configLoaded = true;
  } else {
    // Prvni spusteni — stahnout z GitHubu
    try {
      const resp = await fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/master/${GITHUB_CONFIG_PATH}?v=${Date.now()}`);
      if (resp.ok) {
        const cfg = await resp.json();
        services = cfg.services || DEFAULT_SERVICES;
        settings = cfg.settings || DEFAULT_SETTINGS;
        pricing  = cfg.pricing || DEFAULT_PRICING;
        customWizards = cfg.customWizards || [];
        sharedPins = cfg.pinnedItems || [];
        if (cfg.customSvgIcons) {
          customSvgIcons = cfg.customSvgIcons;
        }
        configLoaded = true;
        await Promise.all([
          db.setKV('services', services),
          db.setKV('settings', settings),
          db.setKV('pricing', pricing),
          db.setKV('customWizards', customWizards),
          db.setKV('customSvgIcons', customSvgIcons),
        ]);
      }
    } catch(e) { /* offline nebo chyba site */ }
  }

  if (!configLoaded) {
    services = DEFAULT_SERVICES;
    settings = DEFAULT_SETTINGS;
    pricing  = DEFAULT_PRICING;
    customWizards = [];
  }

  // Jednorazova migrace (17. 10. 2026): klimatizace se deli na dve chladiva.
  // Konfigurace v tabletu ma prednost pred config.json na GitHubu, takze
  // samotna zmena config.json by se do tabletu nedostala. Uzel se proto
  // prestavi tady — R134a si ponecha lokalni ceny, R1234yf dostane ceny z ceniku.
  await migraceKlimatizace();
  await migraceSportistika();
  await migraceBaar();
  await migraceStratosfera();
  // Appka zustava na tabletu otevrena i pres noc, prepnuti se proto zkousi prubezne
  setInterval(migraceStratosfera, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) migraceStratosfera(); });
  await migraceCenik2026_10();

  // Vzdy stahnout customSvgIcons z GitHubu na pozadi (aby se aktualizovaly i bez reset IndexedDB)
  fetch(`https://raw.githubusercontent.com/${GITHUB_REPO}/master/${GITHUB_CONFIG_PATH}?v=${Date.now()}`)
    .then(r => r.ok ? r.json() : null)
    .then(cfg => {
      if (cfg && cfg.customSvgIcons) {
        customSvgIcons = cfg.customSvgIcons;
        db.setKV('customSvgIcons', customSvgIcons);
        renderTiles();
      }
    })
    .catch(() => {});

  // Pripnute polozky: lokalni + sdilene z GitHubu
  customSvgIcons = await db.getKV('customSvgIcons', {});
  const localPins = await db.getKV('pinnedItems', []);
  pinnedItems = [...localPins];
  if (configLoaded && sharedPins.length) {
    for (const sp of sharedPins) {
      if (!pinnedItems.some(p => p.source === sp.source && p.name === sp.name)) {
        pinnedItems.push(sp);
      }
    }
    await db.setKV('pinnedItems', pinnedItems);
  }

  // Nacist fonty pro PDF
  try {
    const [regBuf, boldBuf] = await Promise.all([
      fetch('./lib/Roboto-Regular.ttf').then(r => r.arrayBuffer()),
      fetch('./lib/Roboto-Bold.ttf').then(r => r.arrayBuffer()),
    ]);
    // Prevest na base64
    function bufToBase64(buf) {
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 4096) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 4096));
      }
      return btoa(binary);
    }
    window._pdfFontRegular = bufToBase64(regBuf);
    window._pdfFontBold = bufToBase64(boldBuf);
    pdfFontLoaded = true;
  } catch(e) { console.warn('Fonty se nepodarilo nacist:', e); }

  renderTiles();
  renderCart();

  // Dozalohovat nezalohovane objednavky (offline fronta) — hned, po navratu
  // site a kazdych 5 minut
  backupPendingOrders();
  window.addEventListener('online', () => backupPendingOrders());
  setInterval(backupPendingOrders, 5 * 60 * 1000);

  // Evidence uskladneni: nacist/dohnat zapis do data repa, po navratu site znovu
  uskladneniSync();
  window.addEventListener('online', () => uskladneniSync());

  // Event listenery
  document.getElementById('btn-clear-cart').onclick = clearCart;
  document.getElementById('btn-custom-item').onclick = showCustomItemDialog;
  document.getElementById('btn-discount').onclick = showDiscountDialog;
  document.getElementById('btn-finish').onclick = showFinishDialog;
  document.getElementById('btn-orders').onclick = showQuickOrders;
  document.getElementById('tile-search').oninput = () => renderTiles();
  document.getElementById('btn-admin').onclick = () => showAdmin();
  document.getElementById('btn-camera').onclick = capturePhoto;
  document.getElementById('btn-share-pins-main').onclick = async () => {
    const btn = document.getElementById('btn-share-pins-main');
    btn.disabled = true;
    btn.textContent = '...';
    const ok = await pushConfigToGitHub();
    btn.textContent = ok ? '✓' : '📌';
    btn.disabled = false;
    if (ok) setTimeout(() => { btn.textContent = '📌'; }, 2000);
  };
  document.getElementById('btn-update').onclick = async () => {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
    window.location.reload();
  };

  // Service Worker — pouze registrace, zadna automaticka aktualizace
  // Aktualizace probiha jen po kliknuti na tlacitko aktualizace
  if ('serviceWorker' in navigator) {
    await navigator.serviceWorker.register('./sw.js').catch(() => null);
  }

  // BroadcastChannel pro komunikaci admin okno <-> hlavni okno
  const adminChannel = new BroadcastChannel('pneu-admin-sync');
  if (new URLSearchParams(location.search).get('admin') === '1') {
    // Admin okno — skryt pokladnu, zobrazit admin
    document.getElementById('header').style.display = 'none';
    document.getElementById('main').style.display = 'none';
    document.body.style.overflow = 'auto';
    document.title = 'Administrace - Pneuservis';
    window._adminChannel = adminChannel;
    openAdminStandalone();
  } else {
    // Hlavni okno — poslouchat na zmeny z adminu
    eetStart();
    adminChannel.onmessage = async (e) => {
      if (e.data === 'eet') { eetStitek(); eetFronta(true); }
      if (e.data === 'reload') {
        // Znovu nacist data z IndexedDB a prekreslat
        services = await db.getKV('services') || services;
        settings = await db.getKV('settings') || settings;
        pricing = await db.getKV('pricing') || pricing;
        customWizards = await db.getKV('customWizards') || customWizards;
        pinnedItems = await db.getKV('pinnedItems') || pinnedItems;
        renderTiles();
        renderCart();
      }
    };
  }
}

document.addEventListener('DOMContentLoaded', init);

// Klimatizace R134a -> Klimatizace / R134a + R1234yf (17. 10. 2026)
async function migraceKlimatizace() {
  // Nazev uzlu se v tabletu muze lisit od config.json (zalomeni, mezery,
  // diakritika), proto se hleda volne: uzel s „klimatizace" v nazvu, ktery
  // ma podrizene polozky a jeste nema vetev R1234yf.
  const norm = t => String(t || '').split('\\n').join(' ').replace(/\s+/g, ' ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
  // Hleda se v celem strome pruvodce, ne jen v prvni urovni
  const najdi = uzel => {
    const deti = Array.isArray(uzel && uzel.children) ? uzel.children : [];
    const k = deti.findIndex(c => norm(c.label).includes('klimatizace') &&
      Array.isArray(c.children) && c.children.some(d => norm(d.label).includes('chladiv')) &&
      !c.children.some(d => norm(d.label).includes('r1234')));
    if (k >= 0) return [deti, k];
    for (const c of deti) { const r = najdi(c); if (r) return r; }
    return null;
  };
  let ch = null, i = -1;
  for (const x of (customWizards || [])) {
    const r = najdi(x.tree);
    if (r) { [ch, i] = r; break; }
  }
  if (!ch) return;
  const stary = ch[i];
  const list = (label, price, extra) => Object.assign(
    { label, price, icon: '', color: '#2196f3', children: [] }, extra || {});
  const r1234 = [
    list('Kompletní plnění \\n0-100g  \\nchladiva', 1000, { final: true }),
    list('Kompletní plnění  \\n101-250g  \\nchladiva', 2000),
    list('Kompletní plnění  \\n251-450g  \\nchladiva', 3000),
    list('Kompletní plnění  \\n451-600g  \\nchladiva', 4000),
    list('1g chladiva \\nnad 600g', 6, { multiply: true, unit: 'ks' }),
    list('Zapojení \\n a kontrola  \\ntěsnosti  \\nklimatizace', 300),
  ];
  ch[i] = {
    label: 'Klimatizace', price: 0, icon: 'klima', color: stary.color || '#00bcd4',
    children: [
      { label: 'R134a \\nklasické', price: 0, icon: 'klima', color: '#ff9800', children: stary.children || [] },
      { label: 'R1234yf \\nekologické', price: 0, icon: 'klima', color: '#8bc34a', children: r1234 },
    ],
  };
  await db.setKV('customWizards', customWizards);
}

// Pneuservis prechazi pod Sportistiku (19. 10. 2026) — jednorazove prepnuti udaju na dokladech.
// Udaje firmy si drzi kazdy tablet u sebe, samotna zmena config.json by se do nich nedostala.
// Prepina jen tablet, ktery ma jeste udaje FO; rucne zmenene udaje nechava byt.
async function migraceSportistika() {
  if (await db.getKV('migrace_sportistika_2026_10', false)) return;
  if (settings && settings.ico === '70620555') {
    Object.assign(settings, {
      firma: 'SPORTISTIKA s.r.o.', ico: '04886879', dic: 'CZ04886879',
      adresa: 'U Nové školy 1215/81, 700 30 Ostrava-Hrabůvka',
      rejstrik: 'C 65486 vedená u Krajského soudu v Ostravě',
      banka_iban: 'CZ5020100000002300970139', banka_bic: 'FIOBCZPPXXX',
    });
    await db.setKV('settings', settings);
  }
  await db.setKV('migrace_sportistika_2026_10', true);
}

// Pneuservis prechazi na FO Ondreje Baara, neplatce DPH (26. 10. 2026) — at se tuhle
// sezonu nemusi zdrazovat o DPH. Stejne jako u Sportistiky jednorazove prepne udaje
// v tabletu; prepina jen tablet s udaji Sportistiky nebo FO Stratil.
async function migraceBaar() {
  if (await db.getKV('migrace_baar_2026_10', false)) return;
  if (settings && (settings.ico === '04886879' || settings.ico === '70620555')) {
    Object.assign(settings, {
      firma: 'Ondřej Baar', ico: '87162296', dic: '',
      adresa: 'Václava Jiřikovského 145/40, 700 30 Ostrava-Dubina',
      rejstrik: '',
      banka_iban: 'CZ8655000000009195549001', banka_bic: 'RZBCCZPP',
    });
    await db.setKV('settings', settings);
  }
  await db.setKV('migrace_baar_2026_10', true);
}

// Od 1. 1. 2027 vede pneuservis STRATOSFERA s.r.o., neplatce DPH (Tomas 31. 12. 2026,
// udaje z obchodniho rejstriku, DPH overeno v registru platcu). Do pulnoci 31. 12. bezi
// dal FO Baar, prepne se to samo podle data. Bez priznaku „hotovo" schvalne: kdyby
// otevrene okno administrace ulozilo stare udaje, prepne se to znovu.
const STRATOSFERA_OD = new Date(2027, 0, 1);
const FIRMA_BAAR = {
  firma: 'Ondřej Baar', ico: '87162296', dic: '',
  adresa: 'Václava Jiřikovského 145/40, 700 30 Ostrava-Dubina',
  rejstrik: '',
  banka_iban: 'CZ8655000000009195549001', banka_bic: 'RZBCCZPP',
};
const FIRMA_STRATOSFERA = {
  firma: 'STRATOSFERA s.r.o.', ico: '03067556', dic: '',
  adresa: 'U Nové školy 1215/81, 700 30 Ostrava-Hrabůvka',
  rejstrik: 'C 59249 vedená u Krajského soudu v Ostravě',
  banka_iban: 'CZ1920100000002100611086', banka_bic: 'FIOBCZPPXXX',
};
async function migraceStratosfera() {
  if (new Date() < STRATOSFERA_OD) return;
  if (!settings || !['87162296', '04886879', '70620555'].includes(settings.ico)) return;
  Object.assign(settings, FIRMA_STRATOSFERA);
  await db.setKV('settings', settings);
}

// Zakazku z roku 2026 fakturuje i po prechodu FO Baar (vcetne jeho uctu v QR).
function firmaZakazky(o) {
  const m = String((o && o.datum) || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m && settings.ico === FIRMA_STRATOSFERA.ico && new Date(+m[3], +m[2] - 1, +m[1]) < STRATOSFERA_OD) {
    return Object.assign({}, settings, FIRMA_BAAR);
  }
  return settings;
}

// Cenik prezuti podle webu ovapneu.cz (28. 10. 2026, Tomas): plech a ALU +100,
// RunFlat R20 2 800, sada za sadu 1 000–1 600, bez vymeny brzdove kapaliny. Tablet si pruvodce drzi
// u sebe, proto se ceny prepisi jednorazove tady.
const CENIK_2026_10 = {
  komplet: {
    plech:   { R16: 1100, R17: 1200 },
    alu:     { R16: 1300, R17: 1400, R18: 1500, R19: 1600, R20: 1800 },
    runflat: { R16: 2000, R17: 2200, R18: 2400, R19: 2600, R20: 2800 },
  },
  sada: { R16: 1000, R17: 1100, R18: 1200, R19: 1300, R20: 1400, R21: 1500, R22: 1600 },
};
async function migraceCenik2026_10() {
  if (await db.getKV('migrace_cenik_2026_10', false)) return;
  const norm = t => String(t || '').split('\\n').join(' ').replace(/\s+/g, ' ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
  const rozmer = t => (norm(t).match(/r\s*(\d\d)/) || [])[1];
  const nastav = (uzly, ceny) => {
    for (const u of (uzly || [])) {
      const r = rozmer(u.label);
      if (r && ceny['R' + r] != null) u.price = ceny['R' + r];
    }
  };
  for (const w of (customWizards || [])) {
    const nazev = norm(w.name), deti = (w.tree && w.tree.children) || [];
    if (nazev.includes('komplet')) {
      for (const typ of deti) {
        const t = norm(typ.label);
        const ceny = t.includes('plech') ? CENIK_2026_10.komplet.plech
          : t.includes('runflat') || t.includes('profil') ? CENIK_2026_10.komplet.runflat
          : t.includes('alu') ? CENIK_2026_10.komplet.alu : null;
        if (ceny) nastav(typ.children, ceny);
      }
    } else if (nazev.includes('sada za sadu')) {
      nastav(deti, CENIK_2026_10.sada);
    }
  }
  // Vymena brzdove kapaliny mela misto ceny 100 000 000 — Tomas ji vypnul
  const bezKapaliny = uzel => {
    if (!uzel || !Array.isArray(uzel.children)) return;
    uzel.children = uzel.children.filter(c => !(norm(c.label).includes('brzdove kapaliny') &&
      norm(c.label).includes('vymena') && Number(c.price) >= 1000000));
    uzel.children.forEach(bezKapaliny);
  };
  for (const w of (customWizards || [])) bezKapaliny(w.tree);
  if (pricing && pricing.komplet) {
    const k = pricing.komplet;
    if (k['Osobni (plech)']) Object.assign(k['Osobni (plech)'], CENIK_2026_10.komplet.plech);
    if (k['Osobni (ALU)']) Object.assign(k['Osobni (ALU)'], CENIK_2026_10.komplet.alu);
    if (k['RunFlat / Profil < 50']) Object.assign(k['RunFlat / Profil < 50'], CENIK_2026_10.komplet.runflat);
  }
  if (pricing && pricing.sada && pricing.sada.Standardni) Object.assign(pricing.sada.Standardni, CENIK_2026_10.sada);
  await db.setKV('customWizards', customWizards);
  await db.setKV('pricing', pricing);
  await db.setKV('migrace_cenik_2026_10', true);
}
