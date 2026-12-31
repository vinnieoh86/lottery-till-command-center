// Runs against the actual app functions with an isolated DOM/cloud fixture.
// No calls to production Supabase or OCR. Run: node --test tests/scan-workflow.test.cjs
const {test}=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"..","app.js"),"utf8").split("\nelements.businessDate.value = state.businessDate;")[0];
function fixture(){
  const nodes=new Map();
  const body={classList:{toggle(){}}};
  const create=()=>({hidden:true,disabled:false,value:"",dataset:{},classList:{toggle(){},add(){},remove(){}},querySelector(){return create()},querySelectorAll(){return []},textContent:"",style:{},setAttribute(){},getAttribute(){return "false"},focus(){document.activeElement=this},scrollIntoView(){},select(){this.selected=true},closest(){return null},getClientRects(){return [1]},validity:{valid:true}});
  const document={body,activeElement:null,querySelector(s){if(!nodes.has(s))nodes.set(s,create());return nodes.get(s)},querySelectorAll(){return []},getElementById(id){return this.querySelector("#"+id)}};
  const storage={getItem(){return null},setItem(){},removeItem(){}};
  const context=vm.createContext({document,window:{setTimeout(){},clearTimeout(){}},localStorage:storage,sessionStorage:storage,console,Date,Intl,URL,Math,assert,setTimeout,clearTimeout});
  vm.runInContext(source,context);
  const run=code=>vm.runInContext(code,context);
  run(`accessRole="user"; currentUser={name:"Test employee"}; inventory=[
      {box:"1",bookNumber:"1001",name:"Game A",value:5},
      {box:"2",bookNumber:"1002",name:"Game B",value:5},
      {box:"3",bookNumber:"1003",name:"Game C",value:5},
      {box:"4",bookNumber:"1004",name:"Game D",value:5}];
    state.businessDate=todayIso(); state.dailyLogs={}; state.scanRecords={};
    const testDate=state.businessDate;
    const prev=previousOpenDate(testDate);
    state.dailyLogs[prev]={entries:Object.fromEntries(inventory.map(g=>[g.box,{todayEnding:1}])),savedAt:prev+"T12:00:00Z"};
    inventory.forEach(g=>getEntry(g).todayEnding=3);
    hydrateActiveDay();
    // Isolate DOM and remote side effects for deterministic logic tests.
    persistState=()=>{}; render=()=>{}; renderGames=()=>{};renderTillInputs=()=>{};renderTotals=()=>{};
    renderCalendar=()=>{};renderScanReview=()=>{};saveCloudState=async()=>{};setActiveView=()=>{};
    focusFirstScanCorrection=()=>{};syncActiveDayDraft=()=>{getDayLog().till={...state.till};};
    function summaryRecord(overrides={}) { return {id:"summary",type:"sales-summary",status:"pending-review",savedAt:testDate+"T12:00:00Z",selectedBusinessDate:testDate,parsed:{reportDate:testDate,reportDateVerified:true,grossSales:100,onlineCancels:0,onlineCashes:null,cashlessOnlineOnlySales:3,instantCashes:10,cashlessInstantSales:0,officePayout:0,misprintWithoutCancel:0,adjustments:0,fieldConfidence:{},...overrides}}; }
    function manualRecord(overrides={}) { return {id:"manual",type:"manual-instant",status:"pending-review",savedAt:testDate+"T12:01:00Z",selectedBusinessDate:testDate,parsed:{reportDate:testDate,reportDateVerified:true,totalsByGame:[{gameNumber:"1001",amount:10},{gameNumber:"1002",amount:-5},{gameNumber:"1003",amount:10,confidence:"low"}],...overrides}}; }
  `);
  return run;
}
test("explicit zero is valid, unreadable OCR stays empty; existing saved amounts are kept",()=>{
  const run=fixture();
  run(`getDayLog().till.grossSales=42; const r=summaryRecord(); state.scanRecords[testDate]=[r]; primePendingScanDraftForAdmin();
      const d=liveScanDraft("sales-summary");
      assert.equal(d.values.grossSales,42); assert.ok(d.attention.grossSales);
      assert.equal(d.values.onlineCancels,0); assert.equal(d.values.onlineCashes,""); assert.ok(d.attention.onlineCashes);
      assert.equal(normalizeParsedSalesSummary({grossSales:"N/A"}).grossSales,null);
      assert.equal(normalizeParsedSalesSummary({grossSales:0,warnings:["Gross sales unreadable"]}).grossSales,null);
      assert.equal(readScanNumber("($12.50)"),-12.5); assert.equal(readScanNumber("N/A"),null);`);
});
test("two report drafts coexist; employee may correct today's scan, never a past date",()=>{
  const run=fixture();
  run(`state.scanRecords[testDate]=[summaryRecord(),manualRecord()]; primePendingScanDraftForAdmin();
    assert.ok(isActiveManualReview()); assert.ok(isActiveSalesSummaryReview());
    assert.equal(getDisplayedManualValue(inventory[0]),10);
    assert.equal(getDisplayedManualValue(inventory[1]),-5);
    assert.equal(manualCellState(inventory[1]),"error"); assert.equal(manualCellState(inventory[2]),"error");
    acknowledgeScanValue("manual-instant","3",10); assert.equal(manualCellState(inventory[2]),"match");
    assert.equal(manualCellState(inventory[3]),"error");
    const past=previousOpenDate(testDate); state.businessDate=past; primePendingScanDraftForAdmin(); assert.equal(canUseScanDraft(),false);
    state.businessDate=testDate; primePendingScanDraftForAdmin(); assert.equal(getDisplayedManualValue(inventory[2]),10); assert.equal(manualCellState(inventory[2]),"match");`);
});
test("mismatched or unreadable date does not auto-fill; no arbitrary game mapping",()=>{
  const run=fixture();
  run(`const wrong=summaryRecord({reportDate:"2025-01-01"}); state.scanRecords[testDate]=[wrong]; primePendingScanDraftForAdmin(); assert.equal(liveScanDraft("sales-summary"),null);
    const unreadable=summaryRecord({reportDateVerified:false}); assert.ok(scanDateProblem(unreadable,testDate));
    const incomplete=manualRecord({totalsByGame:[{gameNumber:"001",amount:10},{gameNumber:"1001",amount:3},{gameNumber:"1001",amount:7},{gameNumber:"1002",amount:null}]});
    const d=buildLiveScanDraft(incomplete,testDate); assert.equal(d.values["1"],10); assert.ok(d.attention["2"]); assert.equal(Object.hasOwn(d.values,"3"),false);
    assert.equal(normalizeParsedReportDate("2026-02-31"),"");`);
});
test("both drafts submit independently; absent and saved values are never silently overwritten",async()=>{
  const run=fixture();
  await run(`(async()=>{state.scanRecords[testDate]=[summaryRecord(),manualRecord()];
    getDayLog().till.grossSales=42; hydrateActiveDay(); primePendingScanDraftForAdmin();
    showAppConfirm=async()=>true;
    await applySalesSummaryScan(); assert.equal(state.scanRecords[testDate][0].status,"pending-review");
    acknowledgeScanValue("sales-summary","grossSales",42); acknowledgeScanValue("sales-summary","onlineCashes",0);
    await applySalesSummaryScan(); assert.equal(state.till.grossSales,42); assert.equal(state.till.onlineCashes,0);
    assert.equal(state.scanRecords[testDate][0].status,"reviewed"); assert.ok(isActiveManualReview());
    acknowledgeScanValue("manual-instant","2",10); acknowledgeScanValue("manual-instant","3",10); acknowledgeScanValue("manual-instant","4",10);
    await applyManualInstantScan(); assert.equal(getEntry(inventory[0]).manualInstantSold,10); assert.equal(state.scanRecords[testDate][1].status,"reviewed");
  })()`);
});
test("historical Save waits for approval, then focuses next incorrect cell (not a valid one)",async()=>{
 const run=fixture();
 await run(`(async()=>{accessRole="admin"; const date=previousOpenDate(testDate); state.businessDate=date; getDayLog().savedAt=date+"T12:00:00Z";
   const fields=inventory.map((game,i)=>({dataset:{field:"manualInstantSold",previousValue:"20"},disabled:false,readOnly:false,value:i===2?"":"20",validity:{valid:true},closest(sel){return sel==="tr"?{dataset:{inventoryId:game.box}}:null},getClientRects(){return [1]},focus(){document.activeElement=this},select(){this.selected=true},scrollIntoView(){}}));
   elements.gameRows.querySelectorAll=()=>fields; manualCellState=(game)=>game.box==="3"||game.box==="4"?"error":"match";
   let commits=0; let saves=0;
   savePreviousDateDraftChange=()=>{saves++}; showAppConfirm=async()=>true;
   assert.equal(await confirmPreviousDateFieldChange(fields[0],"20","10",()=>{},()=>{commits++}),true);
   assert.equal(commits,1); assert.equal(saves,1); assert.equal(document.activeElement,fields[2]); assert.ok(fields[2].selected);
   showAppConfirm=async()=>false;
   assert.equal(await confirmPreviousDateFieldChange(fields[0],"20","30",()=>{},()=>{commits++}),false);
   assert.equal(commits,1); assert.equal(saves,1); assert.equal(document.activeElement,fields[0]);
 })()`);
});
test("parser response is applied directly to the selected date even if cloud refresh is deferred",async()=>{
 const run=fixture();
 await run(`(async()=>{const r={id:"queued",type:"sales-summary",status:"processing",selectedBusinessDate:testDate,photo:{url:"https://fixture.invalid/receipt"}}; state.scanRecords[testDate]=[r];
   invokeBackgroundParser=async()=>({ok:true,parsed:summaryRecord({onlineCashes:4}).parsed});
   await processQueuedScanRecord(testDate,r);
   assert.equal(state.scanRecords[testDate][0].status,"pending-review");
   assert.equal(state.businessDate,testDate); primePendingScanDraftForAdmin(); assert.equal(liveScanDraft("sales-summary").values.onlineCashes,4);
   const r2={...r,id:"wrong",status:"processing"}; state.scanRecords[testDate].push(r2);
   invokeBackgroundParser=async()=>({ok:true,parsed:summaryRecord({reportDate:"2025-01-01"}).parsed});
   await processQueuedScanRecord(testDate,r2); assert.equal(state.businessDate,testDate); primePendingScanDraftForAdmin();
   assert.equal(liveScanDraft("sales-summary").recordKey,"id:queued");
 })()`);
});
