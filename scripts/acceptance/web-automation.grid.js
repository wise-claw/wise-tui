// swift scripts/acceptance/web-automation.swift src-tauri/src/web_automation.rs scripts/acceptance/web-automation.grid.js
// Call the injected runtime directly. Check a unique control within the
// requested record so an unrelated visible row cannot pass the assertion.
const api=window.__wiseAuto, report=[], count=40;
for (const kind of ["table","aria"]) {
  for (const size of [2000,10000]) {
    const markup=Array.from({length:size},(_,i)=>{
      const fields=['客户 '+i%50,'分店 '+Math.floor(i/50),'订单 '+i,'<button id="edit-'+i+'">编辑</button>'];
      return kind==="table"
        ? '<tr data-row-key="'+i+'"><td>'+fields.join('</td><td>')+'</td></tr>'
        : '<div role="row" data-row-key="'+i+'">'+fields.map(text=>
          '<div role="gridcell"><span>'+text+'</span></div>').join("")+'</div>';
    }).join("");
    document.body.innerHTML=kind==="table" ? '<table>'+markup+'</table>' : '<div role="grid">'+markup+'</div>';
    const rows=document.querySelectorAll('[data-row-key]');
    void document.body.offsetHeight;
    for(const mode of ["order","common","tail","varied","updated","missing","hidden"]) {
      const samples=[];
      let firstMs;
      for(let i=-1;i<count;i++) {
        const id=mode==="common" ? 51 : mode==="varied" || mode==="updated" ? (i+1)*313%size : size-1;
        const opts=mode==="order" ? {within:'row=订单 '+id}
          : {within:'row=客户 '+id%50,also:'分店 '+(mode==='missing'?size:Math.floor(id/50))};
        if(mode==='updated') {
          const cell=rows[i+1].children[2];
          (cell.firstElementChild || cell).firstChild.data='变化 '+i;
        }
        if(mode==='hidden') rows[id].style.opacity=i%2===0?'0':'1';
        const expect=mode!=="missing" && (mode!=="hidden" || i%2!==0);
        const start=performance.now();
        const res=api.checkWait({...opts,target:"#edit-"+id});
        const elapsed=performance.now()-start;
        if (res.ok===false || !!res.done!==expect) throw Error(JSON.stringify({kind,size,mode,i,res}));
        if(i===-1) firstMs=elapsed;
        else samples.push(elapsed);
      }
      samples.sort((a,b)=>a-b);
      const percentile=p=>samples[Math.ceil(p*count)-1];
      report.push(JSON.stringify({kind,size,mode,count,firstMs,p50:percentile(.5),p95:percentile(.95)}));
    }
  }
}
return report.join("\n");
