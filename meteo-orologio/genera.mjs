// Meteo per il quadrante "Pippo Instinct" (Garmin Instinct 2)
//
// Gira su GitHub Actions ogni mezz'ora. Scarica le ultime misure:
//   - ARPAV Veneto: temperatura dell'aria e pioggia di ~190 stazioni automatiche
//   - aeroporti (METAR, Aeronautica Militare e aeroporti civili): tempo osservato e temperatura
// e scrive un file piccolissimo per ogni zona di 0,1° x 0,1° (circa 11 x 8 km) tra
// Emilia, Lombardia, Trentino-Alto Adige, Veneto e Friuli. L'orologio scarica solo il file
// della zona in cui si trova e sceglie da se' la stazione piu' vicina.
// I file vanno nel ramo "meteo-dati" del repository (sostituito a ogni giro, senza storia)
// e l'orologio li legge da raw.githubusercontent.com.
//
//   t/454_118.txt  ->  una riga per stazione:
//     A,lat,lon,temperatura,pioggia_mm_30min,ora_unix      (ARPAV)
//     M,lat,lon,condizione_garmin,temperatura,ora_unix     (aeroporto, METAR)
//
// Fonti: ARPAV – Servizio Centro Meteorologico di Teolo (licenza CC BY, dati in tempo reale
// non validati); METAR da aviationweather.gov (NOAA). Nessuna previsione: solo misure.
//
// Uso: node meteo-orologio/genera.mjs <cartella_di_uscita>

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
async function scarica(url, json = false) {
  for (let tentativo = 1; tentativo <= 2; tentativo++) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA, Accept: json ? "application/json" : "*/*" },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      if (json) return await r.json();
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
// Tempo osservato (fenomeni + nuvolosita') -> codici "condizione" di Garmin usati dal quadrante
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
  const ordine = { SKC: 0, CLR: 0, NSC: 0, NCD: 0, CAVOK: 0, FEW: 1, SCT: 2, BKN: 3, OVC: 4, OVX: 4 };
  let max = ordine[String(m.cover || "").toUpperCase()] ?? -1;
  for (const c of Array.isArray(m.clouds) ? m.clouds : []) {
    max = Math.max(max, ordine[String(c.cover || "").toUpperCase()] ?? -1);
  }
  if (max <= 0) return 0;      // sereno
  if (max === 1) return 23;    // quasi sereno
  if (max === 2) return 1;     // poco nuvoloso
  if (max === 3) return 2;     // molto nuvoloso
  return 20;                   // coperto
}

async function misureMetar() {
  const bbox = [ZONA.lat0 - 0.7, ZONA.lon0 - 0.9, ZONA.lat1 + 0.7, ZONA.lon1 + 0.9].map((v) => v.toFixed(2)).join(",");
  try {
    const lista = await scarica("https://aviationweather.gov/api/data/metar?format=json&bbox=" + bbox, true);
    const buoni = (Array.isArray(lista) ? lista : [])
      .filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lon) && Number.isFinite(m.obsTime))
      .filter((m) => adesso - m.obsTime <= MAX_ETA_S)
      .map((m) => ({ id: m.icaoId, lat: m.lat, lon: m.lon, w: condizioneMetar(m), t: Number.isFinite(m.temp) ? Math.round(m.temp) : null, ts: m.obsTime }));
    log("aeroporti con METAR recente:", buoni.length);
    return buoni;
  } catch (e) {
    log("METAR non disponibili:", e.message);
    return [];
  }
}

// ---------------------------------------------------------------- zone
export function distanzaKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

const r3 = (x) => Math.round(x * 1000) / 1000;

export function scriviZone(dir, arpav, metar) {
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
        ...vicine(metar, RAGGIO_METAR_KM, 2).map((s) => ["M", r3(s.lat), r3(s.lon), s.w, s.t ?? "", s.ts].join(",")),
      ];
      if (righe.length === 0) continue;
      writeFileSync(join(dir, "t", la + "_" + lo + ".txt"), righe.join("\n") + "\n");
      scritte++;
    }
  }
  return scritte;
}

// ---------------------------------------------------------------- avvio
if (import.meta.url === "file://" + process.argv[1]) {
  const [arpav, metar] = await Promise.all([misureArpav(), misureMetar()]);
  const zone = scriviZone(uscita, arpav, metar);
  writeFileSync(
    join(uscita, "info.json"),
    JSON.stringify({
      generato: new Date(adesso * 1000).toISOString(),
      stazioni_arpav: arpav.length,
      aeroporti: metar.length,
      zone,
      fonti: "ARPAV - Servizio Centro Meteorologico di Teolo (CC BY), dati in tempo reale non validati; METAR da aviationweather.gov (NOAA)",
    })
  );
  log("zone scritte:", zone);
}
