const palette = {
  forest: ["#e9eedc", "#fed173", "#f6693e", "#b7c4a2", "#789981", "#43766b", "#224d48", "#133833"],
  dusk: ["#ece6ef", "#f7b683", "#e44a39", "#d6a6a1", "#b27480", "#765574", "#493d60", "#282944"],
};

// Only a text node is customizable. There are no interpolated URLs, styles or attributes from the caller.
export function renderPage(title: string, theme: keyof typeof palette): string {
  const text = title.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const [sky, sunset, sun, fog, ridge, hills, pines, ink] = palette[theme];
  const trees = Array.from({ length: 104 }, (_, i) => {
    const x = i * 6;
    const y = 520 - Math.abs(x - 340) * 0.38 + 12 * Math.sin(i * 0.2);
    const h = 14 + (i * 73 % 41) * (0.35 + Math.abs(x - 340) / 210);
    return `<path transform="translate(${x},${y}) scale(${h / 100})" d="M0 -100L13 -61H8L20 -36H13L28 0H-28L-13 -36H-20L-8 -61H-13Z"/>`;
  }).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Ridge Field Guides</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:0 68px;color:${ink};background:#faf8ef;font:16px Arial,sans-serif}
header,nav,main,footer,.brand,.cta{display:flex;align-items:center}
header,footer{justify-content:space-between;border-bottom:1px solid ${ink}40;height:92px}
.brand{font:bold 28px Georgia,serif;letter-spacing:-1px;gap:12px}nav{gap:38px;font-size:15px}
main{height:612px;justify-content:space-between}section{width:493px;padding-bottom:6px}
small{display:block;font:bold 12px Arial,sans-serif;text-transform:uppercase;letter-spacing:2.1px}
h1{font:normal ${title.length > 30 ? 60 : 82}px/1.01 Georgia,serif;letter-spacing:-3.5px;margin:24px 0;overflow-wrap:anywhere;text-wrap:balance}
p{font-size:19px;color:${ink}c4;line-height:1.55;width:398px;margin-bottom:32px}
.cta{font-weight:bold;justify-content:space-between;width:204px;padding:15px 22px;color:#fff;background:${ink};border-radius:32px}
.cta span{font:24px/1 Arial}footer{height:96px;border-top:1px solid ${ink}40;border-bottom:none}
footer strong{display:block;font:23px Georgia,serif;margin-top:6px}footer small{font-size:10px;opacity:.74}
figure{border-radius:50% 50% 12px 12px;overflow:hidden;margin:0;width:586px;height:538px}
</style></head><body>
<header><div class="brand"><svg width="42" height="32" viewBox="0 0 42 32"><path fill="${ink}" d="M0 30L17 2L34 30ZM20 30L30 12L42 30Z"/><path stroke="#faf8ef" stroke-width="3" fill="none" d="M9 31L17 17L26 32"/></svg>Ridge</div>
<nav><b>Field guides</b><span>Journal</span><span>About us</span></nav></header>
<main><section><small>Field guide &nbsp; / &nbsp; Nº 08</small>
<h1>${text}</h1><p>A weekend route through evergreen valleys, with a lakeside stop just before the last climb.</p>
<div class="cta">Explore the route <span>→</span></div></section>
<figure><svg viewBox="0 0 600 550" xmlns="http://www.w3.org/2000/svg">
<defs><linearGradient id="h" x2="0" y2="1"><stop stop-color="${sky}"/><stop offset="1" stop-color="${sunset}"/></linearGradient></defs>
<rect width="600" height="550" fill="url(#h)"/><circle cx="350" cy="193" r="85" fill="${sun}"/>
<g fill="none" stroke="${ink}" stroke-width="2.4" stroke-linecap="round"><path d="M168 146q11 0 16 8q5 -10 15 -10M203 123q7 -1 12 5q4 -8 11 -8M218 162q8 -1 12 5q3 -7 10 -7"/></g>
<path fill="${fog}" d="M0 206L86 233L157 184L230 256L298 215L369 268L494 167L600 246V550H0Z"/>
<path fill="${ridge}" d="M0 240L138 285L223 248L342 314L388 305L520 219L600 236V550H0Z"/>
<path fill="${hills}" d="M0 222L99 271L194 292L293 340L352 357L503 314L600 270V550H0Z"/>
<path fill="${sunset}" d="M165 365H526L345 501H263Z"/><path stroke="${sky}" stroke-width="3" d="M263 374H425M305 384H367M261 412H325M337 401H387"/>
<g fill="${pines}"><path d="M0 294L130 342L237 358L326 407L214 426L301 463L365 440L339 411L449 370L600 304V550H0Z"/></g>
<g fill="${ink}">${trees}<path d="M0 357L163 405L285 467L383 478L478 426L600 377V550H0Z"/></g>
</svg></figure></main>
<footer><div><small>Location</small><strong>Juniper Valley</strong></div><div><small>Distance</small><strong>8.4 km</strong></div>
<div><small>Elevation gain</small><strong>420 m</strong></div><div><small>Duration</small><strong>3–4 hours</strong></div></footer>
</body></html>`;
}
