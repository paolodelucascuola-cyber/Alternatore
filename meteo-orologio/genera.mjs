// Meteo per il quadrante "Pippo Instinct" (Garmin Instinct 2)
//
// Gira su GitHub Actions ogni ora. Scarica le ultime misure:
//   - ARPAV Veneto: temperatura dell'aria e pioggia di ~190 stazioni automatiche
//   - aeroporti (METAR, Aeronautica Militare e aeroporti civili): fenomeni osservati
//     (pioggia, neve, temporale, nebbia...), nubi basse e temperatura
//   - satellite Meteosat (maschera nuvole EUMETSAT, ogni 15 minuti): quanta parte del cielo
//     e' coperta da nubi, a qualunque quota. Gli aeroporti con "NSC"/"CAVOK" dicono solo che
//     non ci sono nubi sotto i 1500 m: le nubi medie e alte le vede solo il satellite.
// e scrive un file piccolissimo per ogni zona di 0,1° x 0,1° (circa 11 x 8 km) tra
// Emilia, Lombardia, Trentino-Alto Adige, Veneto e Friuli. L'orologio scarica solo il file
// della zona in cui si trova e sceglie da se' la stazione piu' vicina.
// I file vanno nel ramo "meteo-dati" del repository (sostituito a ogni giro, senza storia)
// e l'orologio li legge da raw.githubusercontent.com.
//
//   t/454_118.txt  ->  una riga per stazione:
//     A,lat,lon,temperatura,pioggia_mm_30min,ora_unix            (ARPAV)
//     M,lat,lon,fenomeno_garmin,temperatura,ora_unix,nubi_basse  (aeroporto, METAR)
//        fenomeno vuoto se non c'e' niente da segnalare; nubi_basse 0-4 (sereno..coperto), -1 non note
//     S,codice_icao,lat,lon                                    (i 3 aeroporti piu' vicini, anche senza
//        bollettino recente: l'orologio li interroga direttamente se questi file sono vecchi)
//     N,percentuale_cielo_coperto,ora_unix                       (satellite, entro 12 km dal centro zona)
//
// Fonti: ARPAV – Servizio Centro Meteorologico di Teolo (licenza CC BY, dati in tempo reale
// non validati); METAR da aviationweather.gov (NOAA); maschera nuvole EUMETSAT da
// view.eumetsat.int. Nessuna previsione: solo misure.
//
// Uso: node meteo-orologio/genera.mjs <cartella_di_uscita>

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

const ARPAV = "https://meteo.arpa.veneto.it/meteo/dati_meteo/xml/";
const ELENCHI = ["stazioni.xml", "stazioni_neve.xml"];
const UA = "meteo-orologio (github.com/paolodelucascuola-cyber/Alternatore)";
const MAX_ETA_S = 2 * 3600;          // misure piu' vecchie di 2 ore non valgono
const ZONA = { lat0: 44.0, lat1: 47.2, lon0: 8.0, lon1: 13.9 };   // zone coperte
const RAGGIO_ARPAV_KM = 37;          // 30 km dal punto + mezza diagonale della zona
const RAGGIO_METAR_KM = 67;          // 60 km dal punto + mezza diagonale della zona

const uscita = process.argv[2] || "_meteo";
const adesso = Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------------------------------------------------------------- rete
async function scarica(url, json = false, binario = false) {
  for (let tentativo = 1; tentativo <= 2; tentativo++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA, Accept: json ? "application/json" : "*/*" },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      if (json) return await r.json();
      if (binario) return Buffer.from(await r.arrayBuffer());
      return Buffer.from(await r.arrayBuffer()).toString("latin1");   // ARPAV e' ISO-8859-1
    } catch (e) {
      if (tentativo === 2) throw new Error(url + ": " + e.message);
      await new Promise((ok) => setTimeout(ok, 2000));
    }
  }
}

// ---------------------------------------------------------------- XML ARPAV
function tag(blocco, nome, da = 0) {
  const i = blocco.indexOf("<" + nome + ">", da);
  if (i < 0) return "";
  const j = blocco.indexOf("</" + nome + ">", i);
  if (j < 0) return "";
  let v = blocco.slice(i + nome.length + 2, j).trim();
  if (v.startsWith("<![CDATA[")) v = v.slice(9, v.lastIndexOf("]]>"));
  return v.trim();
}

function blocchi(testo, nome) {
  const out = [];
  const a = "<" + nome + ">";
  const c = "</" + nome + ">";
  let i = testo.indexOf(a);
  while (i >= 0) {
    const j = testo.indexOf(c, i);
    if (j < 0) break;
    out.push(testo.slice(i, j + c.length));
    i = testo.indexOf(a, j);
  }
  return out;
}

// "YYYYMMDDHHMM" in ora solare fissa (UTC+1 tutto l'anno) -> secondi Unix
export function istanteArpav(s) {
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10) - 1, +s.slice(10, 12)) / 1000;
}

// ultima misura valida del sensore, partendo dal fondo
function ultimaMisura(blocco, min, max) {
  const marca = '<DATI ISTANTE="';
  let i = blocco.lastIndexOf(marca);
  for (let n = 0; i >= 0 && n < 12; n++) {
    const istante = blocco.slice(i + marca.length, i + marca.length + 12);
    const v = parseFloat(tag(blocco, "VM", i));
    if (/^\d{12}$/.test(istante) && Number.isFinite(v) && v >= min && v <= max) {
      return { ts: istanteArpav(istante), v };
    }
    i = blocco.lastIndexOf(marca, i - 1);
  }
  return null;
}

export function leggiElenco(testi) {
  const perId = new Map();
  for (const xml of testi) {
    for (const b of blocchi(xml, "STAZIONE")) {
      const id = tag(b, "IDSTAZ");
      const lat = parseFloat(tag(b, "Y"));
      const lon = parseFloat(tag(b, "X"));
      const file = tag(b, "LINKSTAZ") || (id ? id.padStart(4, "0") + ".xml" : "");
      if (id && file && Number.isFinite(lat) && Number.isFinite(lon)) {
        perId.set(id, { id, nome: tag(b, "NOME"), lat, lon, file });
      }
    }
  }
  return [...perId.values()];
}

export function leggiStazione(xml) {
  let temp = null;
  let pioggia = null;
  for (const s of blocchi(xml, "SENSORE")) {
    const tipo = tag(s, "TYPE");
    if (tipo === "TEMP" && !temp) temp = ultimaMisura(s, -40, 50);
    else if (tipo === "PREC" && !pioggia) pioggia = ultimaMisura(s, 0, 500);
  }
  if (!temp) return null;
  return {
    t: Math.round(temp.v * 10) / 10,
    ts: temp.ts,
    p: pioggia && Math.abs(pioggia.ts - temp.ts) <= 3600 ? Math.round(pioggia.v * 10) / 10 : 0,
  };
}

async function misureArpav() {
  const testi = [];
  for (const f of ELENCHI) {
    try {
      testi.push(await scarica(ARPAV + f));
    } catch (e) {
      log("elenco ARPAV non disponibile:", e.message);
    }
  }
  const stazioni = leggiElenco(testi);
  log("stazioni ARPAV in elenco:", stazioni.length);
  const misure = [];
  let errori = 0;
  // poche richieste alla volta, per non pesare sul server ARPAV
  for (let i = 0; i < stazioni.length; i += 4) {
    await Promise.all(
      stazioni.slice(i, i + 4).map(async (s) => {
        try {
          const d = leggiStazione(await scarica(ARPAV + s.file));
          if (d && adesso - d.ts <= MAX_ETA_S) misure.push({ ...s, ...d });
        } catch (e) {
          errori++;
        }
      })
    );
  }
  log("stazioni ARPAV con temperatura recente:", misure.length, "- errori:", errori);
  return misure;
}

// ---------------------------------------------------------------- METAR
// Fenomeni osservati -> codici "condizione" di Garmin usati dal quadrante (null se nessuno).
// La nuvolosita' e' a parte (nubiMetar), perche' NSC/CAVOK non dicono nulla delle nubi alte.
export function condizioneMetar(m) {
  const wx = String(m.wxString || "").toUpperCase();
  if (wx.includes("TS")) return 6;                                   // temporale
  if (/GR|GS/.test(wx)) return 10;                                   // grandine
  if (/SN|SG|PL/.test(wx)) return /RA|DZ/.test(wx) ? 7 : 4;          // neve, misto
  if (wx.includes("FZRA") || wx.includes("FZDZ")) return 49;         // pioggia che gela
  if (/RA|DZ/.test(wx)) {
    if (wx.includes("+")) return 15;                                 // pioggia forte
    if (wx.includes("-")) return wx.includes("DZ") ? 31 : 14;       // pioviggine, pioggia debole
    return 3;                                                        // pioggia
  }
  if (wx.includes("FG")) return 8;                                   // nebbia
  if (wx.includes("BR")) return 29;                                  // foschia
  if (/HZ|FU|DU|SA/.test(wx)) return 9;                              // caligine, fumo, polvere
  if (/SQ|FC/.test(wx)) return 36;                                   // groppi
  return null;
}

// Nubi riportate dall'aeroporto: 1 FEW, 2 SCT, 3 BKN, 4 OVC; -1 se non dice nulla di utile
// (SKC/CLR/NSC/NCD/CAVOK riguardano solo le nubi basse, sopra potrebbe essere coperto).
export function nubiMetar(m) {
  const ordine = { FEW: 1, SCT: 2, BKN: 3, OVC: 4, OVX: 4 };
  let max = ordine[String(m.cover || "").toUpperCase()] ?? -1;
  for (const c of Array.isArray(m.clouds) ? m.clouds : []) {
    max = Math.max(max, ordine[String(c.cover || "").toUpperCase()] ?? -1);
  }
  return max;
}

// Tutti gli aeroporti che hanno mandato un METAR, anche vecchio: l'orologio li usa per chiedere
// da se' l'ultimo bollettino a aviationweather.gov quando i file di questo repository sono vecchi.
let aeroportiNoti = [];

async function misureMetar() {
  const bbox = [ZONA.lat0 - 0.7, ZONA.lon0 - 0.9, ZONA.lat1 + 0.7, ZONA.lon1 + 0.9].map((v) => v.toFixed(2)).join(",");
  try {
    const lista = await scarica("https://aviationweather.gov/api/data/metar?format=json&bbox=" + bbox, true);
    const conPosizione = (Array.isArray(lista) ? lista : []).filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lon));
    aeroportiNoti = [...new Map(conPosizione.filter((m) => /^[A-Z]{4}$/.test(String(m.icaoId)))
      .map((m) => [m.icaoId, { id: m.icaoId, lat: m.lat, lon: m.lon }])).values()];
    const buoni = conPosizione
      .filter((m) => Number.isFinite(m.obsTime))
      .filter((m) => adesso - m.obsTime <= MAX_ETA_S)
      .map((m) => ({ id: m.icaoId, lat: m.lat, lon: m.lon, w: condizioneMetar(m), n: nubiMetar(m), t: Number.isFinite(m.temp) ? Math.round(m.temp) : null, ts: m.obsTime }));
    log("aeroporti con METAR recente:", buoni.length);
    return buoni;
  } catch (e) {
    log("METAR non disponibili:", e.message);
    return [];
  }
}

// ---------------------------------------------------------------- satellite
// Maschera nuvole di Meteosat (EUMETSAT, posizione 0°), un'immagine ogni 15 minuti.
// Ogni pixel (circa 3-5 km) e' "nuvola" o "sereno". Si scarica una sola immagine piccola di
// tutta l'area e per ogni zona si conta quanti pixel nuvolosi ci sono entro 12 km.
const EUMETVIEW = "https://view.eumetsat.int/geoserver/msg_fes/clm/ows";
const PASSO_SAT = 0.025;              // gradi per pixel dell'immagine richiesta
const RAGGIO_NUBI_KM = 12;
const MAX_ETA_SAT_S = 3600;

// Decodifica un PNG non interlacciato (RGB, RGBA, grigi, tavolozza) -> funzione pixel(x, y) = [r, g, b, a]
export function decodificaPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("non e' un PNG");
  let p = 8, w = 0, h = 0, prof = 0, tipo = 0, inter = 0, tav = null, trasp = null;
  const dati = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const nome = buf.toString("ascii", p + 4, p + 8);
    const c = buf.subarray(p + 8, p + 8 + len);
    if (nome === "IHDR") { w = c.readUInt32BE(0); h = c.readUInt32BE(4); prof = c[8]; tipo = c[9]; inter = c[12]; }
    else if (nome === "PLTE") tav = c;
    else if (nome === "tRNS") trasp = c;
    else if (nome === "IDAT") dati.push(c);
    else if (nome === "IEND") break;
    p += 12 + len;
  }
  if (inter !== 0) throw new Error("PNG interlacciato non gestito");
  const canali = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[tipo];
  if (!canali || (tipo !== 3 && prof !== 8)) throw new Error("PNG tipo " + tipo + "/" + prof + " non gestito");
  const bitPixel = canali * prof;
  const bpp = Math.max(1, bitPixel >> 3);
  const riga = Math.ceil((w * bitPixel) / 8);
  const raw = inflateSync(Buffer.concat(dati));
  const img = Buffer.alloc(riga * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (riga + 1)];
    const src = raw.subarray(y * (riga + 1) + 1, (y + 1) * (riga + 1));
    const out = img.subarray(y * riga, (y + 1) * riga);
    const su = y > 0 ? img.subarray((y - 1) * riga, y * riga) : null;
    for (let i = 0; i < riga; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = su ? su[i] : 0;
      const cc = su && i >= bpp ? su[i - bpp] : 0;
      let v = src[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pp = a + b - cc, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - cc);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
      }
      out[i] = v & 255;
    }
  }
  const pixel = (x, y) => {
    const o = y * riga;
    if (tipo === 3) {
      const bit = x * prof;
      const k = (img[o + (bit >> 3)] >> (8 - prof - (bit & 7))) & ((1 << prof) - 1);
      return [tav[k * 3], tav[k * 3 + 1], tav[k * 3 + 2], trasp && k < trasp.length ? trasp[k] : 255];
    }
    const i = o + x * canali;
    if (tipo === 0) return [img[i], img[i], img[i], 255];
    if (tipo === 4) return [img[i], img[i], img[i], img[i + 1]];
    return [img[i], img[i + 1], img[i + 2], tipo === 6 ? img[i + 3] : 255];
  };
  return { w, h, pixel };
}

// colori della maschera su view.eumetsat.int: nuvola bianca, sereno su terra verde, sul mare blu
export function classePixel([r, g, b, a]) {
  if (a < 128) return 0;                                   // nessun dato
  if (Math.min(r, g, b) > 180) return 2;                   // nuvola
  if (Math.max(r, g, b) - Math.min(r, g, b) > 60) return 1; // sereno (terra o mare)
  return 0;
}

async function nuvolositaSatellite() {
  try {
    const cap = await scarica(EUMETVIEW + "?service=WMS&version=1.3.0&request=GetCapabilities");
    const m = cap.match(/<Dimension[^>]*name="time"[^>]*default="([^"]+)"/);
    if (!m) throw new Error("ora dell'immagine non trovata");
    const ts = Math.floor(Date.parse(m[1]) / 1000);
    if (!Number.isFinite(ts) || adesso - ts > MAX_ETA_SAT_S) throw new Error("immagine troppo vecchia: " + m[1]);
    const box = { lat0: ZONA.lat0 - 0.2, lat1: ZONA.lat1 + 0.2, lon0: ZONA.lon0 - 0.3, lon1: ZONA.lon1 + 0.3 };
    const w = Math.round((box.lon1 - box.lon0) / PASSO_SAT);
    const h = Math.round((box.lat1 - box.lat0) / PASSO_SAT);
    const url = EUMETVIEW + "?service=WMS&version=1.3.0&request=GetMap&layers=clm&styles=&crs=EPSG:4326" +
      "&bbox=" + [box.lat0, box.lon0, box.lat1, box.lon1].join(",") +
      "&width=" + w + "&height=" + h + "&format=image/png&time=" + encodeURIComponent(m[1]);
    const img = decodificaPng(await scarica(url, false, true));
    const passoLon = (box.lon1 - box.lon0) / img.w;
    const passoLat = (box.lat1 - box.lat0) / img.h;
    const classi = new Uint8Array(img.w * img.h);
    let nuvole = 0;
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const c = classePixel(img.pixel(x, y));
        classi[y * img.w + x] = c;
        if (c === 2) nuvole++;
      }
    }
    log("satellite", m[1], img.w + "x" + img.h, "pixel nuvolosi:", nuvole);
    // percentuale di cielo nuvoloso entro RAGGIO_NUBI_KM dal punto (null se non si sa)
    const percentuale = (lat, lon) => {
      const dLat = RAGGIO_NUBI_KM / 111.2;
      const dLon = RAGGIO_NUBI_KM / (111.2 * Math.cos((lat * Math.PI) / 180));
      const y0 = Math.max(0, Math.floor((box.lat1 - lat - dLat) / passoLat));
      const y1 = Math.min(img.h - 1, Math.ceil((box.lat1 - lat + dLat) / passoLat));
      const x0 = Math.max(0, Math.floor((lon - dLon - box.lon0) / passoLon));
      const x1 = Math.min(img.w - 1, Math.ceil((lon + dLon - box.lon0) / passoLon));
      let n = 0, s = 0;
      for (let y = y0; y <= y1; y++) {
        const la = box.lat1 - (y + 0.5) * passoLat;
        for (let x = x0; x <= x1; x++) {
          const lo = box.lon0 + (x + 0.5) * passoLon;
          if (((la - lat) / dLat) ** 2 + ((lo - lon) / dLon) ** 2 > 1) continue;
          const c = classi[y * img.w + x];
          if (c === 2) n++;
          else if (c === 1) s++;
        }
      }
      return n + s >= 10 ? Math.round((100 * n) / (n + s)) : null;
    };
    return { ts, percentuale };
  } catch (e) {
    log("satellite non disponibile:", e.message);
    return null;
  }
}

// ---------------------------------------------------------------- zone
export function distanzaKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

const r3 = (x) => Math.round(x * 1000) / 1000;

export function scriviZone(dir, arpav, metar, sat, aeroporti = []) {
  mkdirSync(join(dir, "t"), { recursive: true });
  let scritte = 0;
  for (let la = Math.round(ZONA.lat0 * 10); la < Math.round(ZONA.lat1 * 10); la++) {
    for (let lo = Math.round(ZONA.lon0 * 10); lo < Math.round(ZONA.lon1 * 10); lo++) {
      const cLat = (la + 0.5) / 10;
      const cLon = (lo + 0.5) / 10;
      const vicine = (lista, raggio, quante) =>
        lista
          .map((s) => ({ s, km: distanzaKm(cLat, cLon, s.lat, s.lon) }))
          .filter((x) => x.km <= raggio)
          .sort((a, b) => a.km - b.km)
          .slice(0, quante)
          .map((x) => x.s);
      const righe = [
        ...vicine(arpav, RAGGIO_ARPAV_KM, 4).map((s) => ["A", r3(s.lat), r3(s.lon), s.t, s.p, s.ts].join(",")),
        ...vicine(metar, RAGGIO_METAR_KM, 2).map((s) => ["M", r3(s.lat), r3(s.lon), s.w ?? "", s.t ?? "", s.ts, s.n].join(",")),
        ...vicine(aeroporti, RAGGIO_METAR_KM, 3).map((s) => ["S", s.id, r3(s.lat), r3(s.lon)].join(",")),
      ];
      const pc = sat ? sat.percentuale(cLat, cLon) : null;
      if (pc !== null) righe.push(["N", pc, sat.ts].join(","));
      if (righe.length === 0) continue;
      writeFileSync(join(dir, "t", la + "_" + lo + ".txt"), righe.join("\n") + "\n");
      scritte++;
    }
  }
  return scritte;
}

// ---------------------------------------------------------------- avvio
if (import.meta.url === "file://" + process.argv[1]) {
  const [arpav, metar, sat] = await Promise.all([misureArpav(), misureMetar(), nuvolositaSatellite()]);
  const zone = scriviZone(uscita, arpav, metar, sat, aeroportiNoti);
  writeFileSync(
    join(uscita, "info.json"),
    JSON.stringify({
      generato: new Date(adesso * 1000).toISOString(),
      stazioni_arpav: arpav.length,
      aeroporti: metar.length,
      satellite: sat ? new Date(sat.ts * 1000).toISOString() : null,
      zone,
      fonti: "ARPAV - Servizio Centro Meteorologico di Teolo (CC BY), dati in tempo reale non validati; METAR da aviationweather.gov (NOAA); maschera nuvole EUMETSAT (view.eumetsat.int)",
    })
  );
  log("zone scritte:", zone);
}
