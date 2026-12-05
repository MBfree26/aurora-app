// Aurora alert: checks the same scores as the website and sends a phone notification via ntfy.
import fs from "node:fs";

const THRESHOLD = Number(process.env.ALERT_THRESHOLD || 30);
const TOPIC = process.env.NTFY_TOPIC;
const MANUAL = process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
const SITE = "https://mbfree26.github.io/aurora-app/";
const STATE_FILE = "alert-state.json";
const QUIET_HOURS = 18; // don't re-alert the same airport within this many hours

const AIRPORTS = [
  {code:"PAFA", name:"Fairbanks, Alaska", lat:64.815, lon:-147.856},
  {code:"PAJN", name:"Juneau, Alaska", lat:58.355, lon:-134.576},
  {code:"CYZF", name:"Yellowknife, Canada", lat:62.463, lon:-114.440},
  {code:"CYXY", name:"Whitehorse, Canada", lat:60.710, lon:-135.067},
  {code:"CYXS", name:"Prince George, Canada", lat:53.884, lon:-122.679},
  {code:"CYEG", name:"Edmonton, Canada", lat:53.310, lon:-113.580},
  {code:"CYYC", name:"Calgary, Canada", lat:51.114, lon:-114.020},
  {code:"CYVR", name:"Vancouver, Canada", lat:49.195, lon:-123.184},
  {code:"CYXE", name:"Saskatoon, Canada", lat:52.171, lon:-106.700},
  {code:"CYWG", name:"Winnipeg, Canada", lat:49.910, lon:-97.239},
  {code:"CYQB", name:"Quebec City, Canada", lat:46.791, lon:-71.393},
  {code:"BIKF", name:"Keflavík, Iceland", lat:63.985, lon:-22.606},
  {code:"ENTC", name:"Tromsø, Norway", lat:69.683, lon:18.919},
  {code:"ESNQ", name:"Kiruna, Sweden", lat:67.822, lon:20.336},
  {code:"EFRO", name:"Rovaniemi, Finland", lat:66.565, lon:25.830}
];

const RAD = Math.PI/180;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const skyFactor = c => c <= 40 ? 1 : c >= 90 ? 0 : (90 - c) / 50;

function sunElevation(lat, lon, date){
  const d = date.getTime()/86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028*d) * RAD;
  const q = 280.459 + 0.98564736*d;
  const L = (q + 1.915*Math.sin(g) + 0.020*Math.sin(2*g)) * RAD;
  const e = (23.439 - 0.00000036*d) * RAD;
  const dec = Math.asin(Math.sin(e)*Math.sin(L));
  const ra = Math.atan2(Math.cos(e)*Math.sin(L), Math.cos(L));
  const gmst = (18.697374558 + 24.06570982441908*d) % 24;
  const lst = ((gmst*15 + lon) % 360) * RAD;
  const ha = lst - ra;
  const la = lat * RAD;
  return Math.asin(Math.sin(la)*Math.sin(dec) + Math.cos(la)*Math.cos(dec)*Math.cos(ha)) / RAD;
}
function darkness(elev){
  if (elev <= -12) return 1;
  if (elev >= -6) return 0;
  return (-6 - elev) / 6;
}
function geomagLat(lat, lon){
  const pl = 80.8*RAD, plon = -72.8*RAD;
  const s = Math.sin(lat*RAD)*Math.sin(pl) + Math.cos(lat*RAD)*Math.cos(pl)*Math.cos(lon*RAD - plon);
  return Math.asin(clamp(s, -1, 1)) / RAD;
}
function modelStrength(kp, glat){
  const edge = 67 - 2.1*kp;
  if (glat < edge - 5) return 0;
  if (glat < edge) return 60*(glat - (edge - 5))/5;
  if (glat <= edge + 10) return 60;
  return Math.max(20, 60 - (glat - edge - 10)*4);
}

async function getJSON(url){
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + " returned " + r.status);
  return r.json();
}

async function loadAurora(){
  const data = await getJSON("https://services.swpc.noaa.gov/json/ovation_aurora_latest.json");
  const grid = new Map();
  for (const [lon, lat, val] of data.coordinates) grid.set(lon + "," + lat, val);
  return grid;
}
const auroraAt = (grid, lat, lon) => grid.get((((Math.round(lon) % 360) + 360) % 360) + "," + Math.round(lat)) ?? 0;

async function loadKp(){
  const rows = await getJSON("https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json");
  const last = rows[rows.length - 1];
  const v = Array.isArray(last) ? last[1] : (last.Kp ?? last.kp_index ?? last.kp);
  const kp = parseFloat(v);
  if (isNaN(kp)) throw new Error("No Kp value");
  return kp;
}
async function loadKpForecast(){
  let rows = await getJSON("https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json");
  if (Array.isArray(rows[0])) rows = rows.slice(1).map(r => ({time_tag: r[0], kp: r[1]}));
  return rows.map(r => ({
    date: new Date(String(r.time_tag).replace(" ", "T").replace(/Z?$/, "Z")),
    kp: parseFloat(r.kp)
  })).filter(r => !isNaN(r.kp) && !isNaN(r.date)).sort((a, b) => a.date - b.date);
}
function kpAt(forecast, date, fallback){
  let kp = null;
  for (const f of forecast) { if (f.date <= date) kp = f.kp; else break; }
  return kp ?? fallback;
}

async function loadWeather(a){
  const url = "https://api.open-meteo.com/v1/forecast?latitude=" + a.lat + "&longitude=" + a.lon +
    "&hourly=cloud_cover,precipitation_probability,precipitation&forecast_days=4&timezone=auto";
  const j = await getJSON(url);
  const off = j.utc_offset_seconds * 1000;
  const raw = j.hourly.cloud_cover;
  return j.hourly.time.map((t, i) => {
    const win = raw.slice(Math.max(0, i - 1), i + 2).filter(v => v !== null);
    const cloud = win.length ? win.reduce((x, y) => x + y, 0) / win.length : 100;
    const pp = (j.hourly.precipitation_probability || [])[i];
    const mm = (j.hourly.precipitation || [])[i] ?? 0;
    // use the forecast probability, but never report less than the forecast rain amount implies
    const rain = Math.max(pp ?? 0, mm >= 0.5 ? 80 : mm >= 0.1 ? 50 : 0);
    return {label: t, date: new Date(Date.parse(t + "Z") - off), cloud, rain};
  });
}

function hourText(label){
  const h = parseInt(label.slice(11, 13), 10);
  const day = new Date(label + ":00Z").toLocaleDateString("en-US", {weekday: "short", timeZone: "UTC"});
  return day + " " + (h % 12 || 12) + (h < 12 ? " AM" : " PM");
}

async function main(){
  if (!TOPIC) throw new Error("NTFY_TOPIC is not set. Add it as a repository secret.");
  const now = new Date();
  console.log("Run started", now.toISOString());
  const grid = await loadAurora();
  let kpNow = null, forecast = [];
  try { kpNow = await loadKp(); } catch (e) { console.log("Kp unavailable:", e.message); }
  try { forecast = await loadKpForecast(); } catch (e) { console.log("Kp forecast unavailable:", e.message); }
  if (kpNow === null && forecast.length) kpNow = kpAt(forecast, now, null);
  const useKp = forecast.length > 0 && kpNow !== null;

  const results = [];
  for (const a of AIRPORTS) {
    try {
      const ovation = auroraAt(grid, a.lat, a.lon);
      const glat = geomagLat(a.lat, a.lon);
      const mNow = useKp ? modelStrength(kpNow, glat) : 0;
      const hours = (await loadWeather(a)).filter(h => h.date >= new Date(now.getTime() - 30*60000)).slice(0, 48);
      let best = null;
      for (const h of hours) {
        const kpH = useKp ? kpAt(forecast, h.date, kpNow) : kpNow;
        const strength = useKp ? clamp(ovation + 0.6*(modelStrength(kpH, glat) - mNow), 0, 100) : ovation;
        const dark = darkness(sunElevation(a.lat, a.lon, h.date));
        const sky = skyFactor(h.cloud);
        const score = strength * sky * dark * (1 - 0.5 * h.rain/100);
        if (!best || score > best.score) best = {score, strength, cloud: h.cloud, dark, rain: h.rain, label: h.label};
      }
      if (best) results.push({...a, ...best});
    } catch (e) {
      console.log(a.code, "failed:", e.message);
    }
  }
  results.sort((x, y) => y.score - x.score);
  console.log("Kp now:", kpNow, "| airports checked:", results.length);
  console.log("Top scores:\n" + results.slice(0, 5).map(r => r.code + " " + Math.round(r.score) + " best hour " + r.label).join("\n"));

  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch (e) {}
  const cutoff = now.getTime() - QUIET_HOURS*3600000;
  const stamp = v => typeof v === "number" ? v : v.t;
  for (const k of Object.keys(state)) if (stamp(state[k]) < cutoff) delete state[k];
  const prevScore = c => state[c] === undefined ? null : (typeof state[c] === "number" ? 0 : state[c].score);

  // Alert on new qualifying airports, or when an earlier alert's score has risen by 10+
  const hits = results.filter(r => {
    if (r.score < THRESHOLD) return false;
    const p = prevScore(r.code);
    if (p === null || r.score >= p + 10) return true;
    console.log(r.code, "scores", Math.round(r.score), "but was alerted recently at", Math.round(p), "- skipped");
    return false;
  });
  let send = hits, test = false;
  if (MANUAL) { test = true; send = hits.length ? hits : results.slice(0, 3); }
  if (!send.length) { console.log("Nothing new to alert."); fs.writeFileSync(STATE_FILE, JSON.stringify(state)); return; }

  const lines = send.slice(0, 5).map(r =>
    r.name + ": score " + Math.round(r.score) + " around " + hourText(r.label) + " local " +
    "(aurora " + Math.round(r.strength) + ", cloud " + Math.round(r.cloud) + "%, dark " + Math.round(r.dark*100) + "%, rain " + Math.round(r.rain) + "%)");
  const top = send[0];
  const res = await fetch("https://ntfy.sh", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({
      topic: TOPIC,
      title: (test ? "Test alert: " : "Aurora alert: ") + top.name.split(",")[0] + " " + Math.round(top.score),
      message: lines.join("\n"),
      tags: ["sparkles"],
      priority: test ? 3 : 4,
      click: SITE
    })
  });
  if (!res.ok) throw new Error("ntfy returned " + res.status);
  console.log("Notification sent.");
  if (!test) for (const r of send) state[r.code] = {t: now.getTime(), score: r.score};
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

main().catch(e => { console.error(e); process.exit(1); });
