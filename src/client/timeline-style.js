export const TIMELINE_CSS = `
dialog.bt-tl,dialog.bt-tl-info{margin:auto;padding:0;border:1px solid var(--bt-line);border-radius:16px;background:var(--bt-card);color:var(--bt-ink);font:14px/1.5 var(--bt-font,system-ui);box-sizing:border-box;max-width:96vw;max-height:94dvh;box-shadow:0 18px 60px #0002}
dialog.bt-tl{--tl-main:#0f6b57;--tl-ok:#137853;--tl-bad:#b54828;--tl-live:#3464bb;--tl-wait:#94600c;--tl-soft:color-mix(in srgb,var(--bt-ink) 73%,var(--bt-card));width:min(1160px,96vw);overflow:hidden}
body[data-ds-dark-theme] dialog.bt-tl{--tl-main:#64cfaf;--tl-ok:#57c699;--tl-bad:#ff9f7f;--tl-live:#94baff;--tl-wait:#f2c077}
.bt-tl::backdrop,.bt-tl-info::backdrop{background:rgba(8,24,20,.36)}
.bt-tl *{box-sizing:border-box}.bt-tl-shell{display:flex;flex-direction:column;max-height:93dvh;overflow:auto}
.bt-tl button{color:inherit;background:transparent;cursor:pointer;font:inherit;border:1px solid var(--bt-line);border-radius:8px;min-height:36px;padding:5px 12px}
.bt-tl button:hover{background:var(--bt-hover)}.bt-tl :focus-visible{outline:2px solid var(--tl-live);outline-offset:-2px}
.bt-tl-head,.bt-tl-summary{display:flex;gap:14px;align-items:center;flex:none;padding:14px 22px}
.bt-tl-head{border-bottom:1px solid var(--bt-line)}.bt-tl-head strong{font-size:17px;overflow-wrap:anywhere}.bt-tl-head small{color:var(--tl-soft);white-space:nowrap}
.bt-tl-head button.bt-tl-close{font-size:24px;line-height:1;border:0;width:40px;height:40px;padding:0;margin-left:auto;flex:none}
.bt-tl-summary{font-size:13px;color:var(--tl-soft);gap:16px}.bt-tl-summary b{margin-right:auto;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--bt-ink)}
.bt-tl-summary span{white-space:nowrap}.bt-tl-summary span:before{content:'';display:inline-block;width:21px;border-top:4px solid var(--tl-main);vertical-align:middle;margin-right:6px}.bt-tl-summary span+span:before{border-color:var(--tl-live);border-width:2px}
.bt-tl-scroll{overflow:auto;min-height:156px;overscroll-behavior:contain;background:radial-gradient(circle,var(--bt-line) .8px,transparent 1px) center/18px 18px}
.bt-tl-plot{position:relative;min-height:100%}.bt-tl-plot>svg{display:block}.bt-tl-plot g{cursor:pointer}.bt-tl-plot g:hover path+path{stroke-width:5}
.bt-tl [data-state]{--tone:var(--tl-live)}.bt-tl [data-state=done]{--tone:var(--tl-ok)}.bt-tl [data-state=failed]{--tone:var(--tl-bad)}.bt-tl :is([data-state=submitted],[data-state=unknown],[data-state=stopping]){--tone:var(--tl-wait)}.bt-tl :is([data-state=cancelled],[data-state=returned]){--tone:var(--tl-soft)}
.bt-tl-admin,.bt-tl-task,.bt-tl-now{position:absolute;transform:translate(-50%,-50%)}.bt-tl-admin{display:grid;place-items:center;border-radius:50%;background:var(--bt-card);width:52px;height:52px;box-shadow:0 0 0 1px var(--bt-line)}
.bt-tl-admin b{position:absolute;top:100%;width:110px;overflow:hidden;text-align:center;text-overflow:ellipsis;white-space:nowrap;margin-top:5px}
.bt-tl-now{font:12px ui-monospace,monospace;color:var(--tl-main);background:var(--bt-card);padding:2px 4px}
.bt-tl-empty{position:absolute;top:18px;left:50%;transform:translateX(-50%);color:var(--tl-soft);white-space:nowrap}
.bt-tl button.bt-tl-task{width:214px;background:var(--bt-card);display:flex;align-items:center;gap:9px;text-align:left;box-shadow:0 3px 12px #142b2411;padding:9px 11px;border-radius:12px;font-size:13px}
.bt-tl button.bt-tl-task:hover{border-color:var(--tone)}.bt-tl-task>span:last-child{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:2px 4px;flex:1;min-width:0}.bt-tl-task b,.bt-tl-task span span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bt-tl-task small{font-weight:600;font-size:12px;color:var(--tone)}
.bt-tl-task span span,.bt-tl-task time{grid-column:1/-1;color:var(--tl-soft)}.bt-tl time{font:12px/1.5 ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums}
dialog.bt-tl-info{width:min(460px,94vw);overflow-wrap:anywhere}.bt-tl-info p{white-space:pre-wrap;color:var(--tl-soft);margin:5px 0}.bt-tl-message{padding:20px}.bt-tl-message strong{color:var(--tone)}
.bt-tl-plot .bt-tl-admin b{top:10px;left:60px;text-align:left;width:min(28vw,120px)}.bt-tl-plot .bt-tl-empty{top:145px;background:var(--bt-card)}
.bt-tl-plot[data-compact] .bt-tl-task{flex-direction:column;text-align:center;gap:2px;padding:6px 3px}.bt-tl-plot[data-compact] .bt-tl-task>span:last-child{width:100%;display:flex;flex-direction:column;align-items:center;gap:0}.bt-tl-plot[data-compact] .bt-tl-task :is(b,span){max-width:100%}.bt-tl-plot[data-compact] time{font-size:11px;line-height:14px;max-width:100%}
@media(max-width:630px){.bt-tl-head,.bt-tl-summary{gap:7px;padding:8px 10px;flex-wrap:wrap}.bt-tl-summary b{width:100%}.bt-tl-summary{font-size:12px}}
`
