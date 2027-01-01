// The arrows preview the palette that the next click will apply.
(() => {
  const key="market-move-colors", themeKey="market-monitor-theme";
  const root=document.documentElement, byId=id=>document.getElementById(id);
  function read(name){try{return localStorage.getItem(name)}catch{return null}}
  function paint(redUp){
    root.dataset.moves=redUp?"red-up":"green-up";
    const button=byId("move-colors");
    if(!button)return;
    const label=redUp?"切换为绿涨红跌":"切换为红涨绿跌";
    button.title=label;
    button.setAttribute("aria-label",label);
  }
  function theme(dark){
    root.dataset.theme=dark?"dark":"light";
    byId("theme-color").content=dark?"#000000":"#ffffff";
    const button=byId("theme");
    if(button) {
      button.setAttribute("aria-pressed",String(dark));
      button.title=dark?"切换到日间模式":"切换到夜间模式";
    }
  }
  const sync=()=>{paint(read(key)==="red-up");theme(read(themeKey)==="dark")};
  sync();
  document.addEventListener("DOMContentLoaded",()=>{
    paint(root.dataset.moves==="red-up");
    byId("move-colors").addEventListener("click",()=>{
      paint(root.dataset.moves!=="red-up");
      try{localStorage.setItem(key,root.dataset.moves)}catch{}
    });
  },{once:true});
  window.addEventListener("storage",e=>{
    if(e.key===key || e.key===null)paint(read(key)==="red-up");
    if(e.key===themeKey || e.key===null)theme(read(themeKey)==="dark");
  });
  window.addEventListener("pageshow",e=>{if(e.persisted)sync()});
})();
