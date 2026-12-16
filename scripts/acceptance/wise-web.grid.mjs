// bun scripts/acceptance/wise-web.grid.mjs [--compare-playwright]
// Use an isolated Wise instance. Measure the client call alone, then check
// the exact down/click pair on the page independently of the driver's reply.
import assert from "node:assert/strict";
import {web,webStream} from "./wise-web-cli.mjs";

assert.equal((await web("tabs")).tabs.length,0);
const size=10000, count=40;
const html=`<!doctype html><meta charset="utf-8">
<style>table{width:600px;table-layout:fixed}td,button{height:24px}</style>
<table><tbody>${Array.from({length:size},(_,i)=>
  '<tr data-row-key="'+i+'"><td>客户 '+(i%50)+'</td><td>分店 '+Math.floor(i/50)+'</td><td>订单 '+i+'</td><td><button>编辑</button></td></tr>').join("")}</tbody></table>
<script>
window.events=[];
for(const type of ['pointerdown','click'])document.addEventListener(type,e=>{
  const row=e.target.closest('tr');
  events.push([type,row?.dataset.rowKey,row?.cells[0].innerText,row?.cells[1].innerText]);
});
window.rows=document.querySelector('table').rows;
rows[53].scrollIntoView({block:'center'});
</script>`;
const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response(html,
  {headers:{"Content-Type":"text/html; charset=utf-8"}})});
const {label:tab}=await web("open",server.url.href,"--snapshot");
const stream=webStream();
async function measure(engine,read,click) {
  for(const mode of ["order","common","rotating","changing"]) {
    const times=[];
    for(let i=-4;i<count;i++) {
      const id=mode==="rotating" ? 51+(i+4)%5 : 51;
      const customer="客户 "+id%50, branch="分店 "+Math.floor(id/50);
      const labels=mode==="order"?["订单 "+id]:[customer,branch];
      if(mode==="changing") await read(`(rows[${9000+i}].cells[2].firstChild.data="更新 ${i}",true)`);
      const start=performance.now();
      await click(labels);
      const elapsed=performance.now()-start;
      assert.deepEqual(await read("events.splice(0)"),
        [["pointerdown",String(id),customer,branch],["click",String(id),customer,branch]]);
      if(i>=0) times.push(elapsed);
    }
    times.sort((a,b)=>a-b);
    const percentile=p=>+times[Math.ceil(p*count)-1].toFixed(2);
    console.log("PASS grid",JSON.stringify({engine,mode,size,count,p50:percentile(.5),p95:percentile(.95)}));
  }
}
try {
  const read=async script=>(await stream.call("eval",{tab,script})).result;
  const view=await stream.call("inspect",{tab});
  assert.ok(view.pageToken);
  await read('(rows[53].scrollIntoView({block:"center"}),events.length=0,true)');
  await measure("Wise",read,([key,also])=>stream.call("click",{
    tab,within:"row="+key,also,target:"role=button:编辑",noWait:true,
  }));
  await stream.close();
  if(process.argv.includes("--compare-playwright")) {
    const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
    const browser=await chromium.launch({channel:"chrome",headless:true});
    try {
      console.log("Chrome",browser.version());
      const page=await browser.newPage();
      await page.goto(server.url.href);
      await measure("Playwright",expr=>page.evaluate(expr),async labels=>{
        let row=page.locator("tr");
        for(const label of labels) row=row.filter({has:page.getByText(label,{exact:true})});
        await row.getByRole("button",{name:"编辑",exact:true}).click({timeout:5000});
      });
    } finally {await browser.close();}
  }
} finally {
  await web("close","--tab",tab);
  server.stop(true);
}
