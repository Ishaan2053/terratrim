import { createHash } from 'node:crypto';

export const STYLE = `
:root{color-scheme:light dark;
--page:light-dark(#f6f7f9,#111418);--card:light-dark(#fff,#1a1e24);--line:light-dark(#dce0e6,#2e343d);
--text:light-dark(#1a1e25,#e7eaef);--soft:light-dark(#566070,#a0aab8);--link:light-dark(#0b57b8,#8ab8ff);
--good:light-dark(#176b3a,#63d391);--bad:light-dark(#a3231f,#ff938a);--warn:light-dark(#7a5200,#efc164);--busy:light-dark(#0b57b8,#8ab8ff)}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:16px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
header,main,footer{max-width:68rem;margin:0 auto;padding:0 1rem}
header{padding-top:2rem}main{padding-bottom:2rem}footer{padding-bottom:3rem;color:var(--soft);font-size:.875rem}
h1,h2,h3,p,dl,dd,ul{margin:0}ul{padding:0;list-style:none}
h1{font-size:1.5rem;line-height:1.25}h2{font-size:1.125rem;margin:2.5rem 0 .75rem}h3{font-size:1rem;font-weight:600}
h2 span{color:var(--soft);font-weight:400}
a{color:var(--link);text-underline-offset:.15em}
a:focus-visible{outline:2px solid var(--link);outline-offset:3px;border-radius:2px}
code{font:.875rem/1.5 ui-monospace,Consolas,monospace}h3 code{font-size:.9375rem}
.soft{color:var(--soft)}.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}.busy{color:var(--busy)}
.note{margin-top:1rem;padding:.75rem 1rem;border:1px solid var(--warn);border-radius:.5rem;background:var(--card)}
.figures{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;margin-top:1.75rem}
.figures dt{color:var(--soft);font-size:.875rem}.figures dd{font-size:1.25rem;font-weight:600;font-variant-numeric:tabular-nums}
.figures .main{grid-column:1/-1}.figures .main dd{font-size:2.5rem;line-height:1.2}
.figures small{font-size:1rem;font-weight:400}
.list{background:var(--card);border:1px solid var(--line);border-radius:.5rem}
.list>li{padding:1rem}.list>li+li{border-top:1px solid var(--line)}
.change{display:grid;gap:.25rem 1rem;grid-template:"state saving" "body body"/1fr auto}
.state{grid-area:state;font-weight:600;font-size:.9375rem}.saving{grid-area:saving;text-align:right;font-variant-numeric:tabular-nums}
.saving strong{font-size:1.125rem}.body{grid-area:body;min-width:0}.body>*+*{margin-top:.25rem}
.links{display:flex;flex-wrap:wrap;gap:.25rem 1rem;font-size:.875rem}
.refusal{display:grid;gap:.125rem 1rem}.refusal p:not(.soft)::first-letter{text-transform:uppercase}
footer ul{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;margin-top:.5rem}
@media(min-width:48rem){
.figures{grid-template-columns:2fr 1fr 1fr 1fr;align-items:end}.figures .main{grid-column:auto}.figures dd{font-size:1.5rem}
.change{grid-template:"state body saving"/10rem 1fr auto}
.refusal{grid-template-columns:20rem 1fr}.refusal .soft{grid-column:2}
}
`;

const digest = createHash('sha256').update(STYLE).digest('base64');

/** Allows exactly the style sheet above and nothing else: no script, image, frame or outside request. */
export const PAGE_POLICY = `default-src 'none'; style-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
