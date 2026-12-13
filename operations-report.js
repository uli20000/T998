(function(){
  'use strict';
  const M=window.OpsMetrics,S=window.OpsSummary,E=id=>document.getElementById(id),escape=opsEscape,labels=new Map(M.AREAS);
  const state={context:'scores',cache:null,monthCache:new Map(),dayCache:new Map(),hoursCache:new Map(),monthLoads:new Map(),request:0,saveQueue:Promise.resolve(),saveError:null,stores:[],catalog:new Map(),weather:new Map(),weatherLoads:new Map(),weatherError:new Map(),records:{delay:[],line:[]}};
  E('opsWeekTabs')?.remove();
  const fmt=(v,d=0)=>v===null||v===undefined?'—':Number(v).toLocaleString('zh-TW',{minimumFractionDigits:d,maximumFractionDigits:d});
  const pct=v=>v===null||v===undefined?'—':fmt(v*100,1)+'%';
  const selectedDate=()=>window.OpsDateControl?.date||opsToday();
  const period=()=>window.OpsDateControl?.period||'day';
  const notify=message=>{E('opsReportStatus').textContent=message;};
  const error=e=>notify(e.message||String(e));
  // 分頁讀取：第一頁先讀；滿 1000 筆才一次並行讀後面 4 頁，避免整月成績明細一頁一頁排隊
  async function paged(table,columns,filter,order='record_date'){
    const page=async offset=>{let q=filter(db.from(table).select(columns));if(order)q=q.order(order);q=table==='t998_score_import_rows'?q.order('row_number'):q.order('id');const r=await q.range(offset,offset+999);if(r.error)throw r.error;return r.data||[];};
    const rows=await page(0);if(rows.length<1000)return rows;
    for(let offset=1000;;offset+=4000){const parts=await Promise.all([0,1,2,3].map(i=>page(offset+i*1000)));for(const part of parts){rows.push(...part);if(part.length<1000)return rows;}}
  }
  async function loadDirectory(){
    if(state.stores.length)return state.stores;
    const result=await db.from('t998_restaurants').select('store_code,restaurant_name').eq('enabled',true).order('store_code');if(result.error)throw result.error;
    state.stores=result.data||[];state.catalog=new Map(state.stores.map(s=>[s.store_code,s]));return state.stores;
  }
  async function loadMonth(date,force=false){
    const month=date.slice(0,7);if(state.monthLoads.has(month))return state.monthLoads.get(month);if(!window.ScoreReadSource.enabled()&&!force&&state.monthCache.has(month))return state.monthCache.get(month);
    const work=(async()=>{
      await loadDirectory();const r=S.range(date,'month');
      const revisionSnapshot=await window.ScoreReadSource.load(db,window.OpsForecast.sampleStart(r.start),r.end);
      const revisionReport=revisionSnapshot?window.ScoreReadSource.within(revisionSnapshot,r.start,r.end):null;
      // 批次讀完就接著讀成績明細，不必等預估、參考資料一起讀完
      const batchWork=revisionReport?Promise.resolve(revisionReport.batches):paged('t998_score_import_batches','*',q=>q.gte('report_date',r.start).lte('report_date',r.end),'report_date');
      const summaryLoad=!revisionReport&&summaryOn()?loadSummary(q=>q.gte('report_date',r.start).lte('report_date',r.end)):null;summaryLoad?.catch(()=>{});
      const rowsWork=scoreWork(batchWork,revisionReport,summaryLoad);
      const [batchRows,reportResult,reference,powerbiData,score]=await Promise.all([
        batchWork,
        db.from('t998_operations_daily_reports').select('*').gte('record_date',r.start).lte('record_date',r.end).order('record_date'),
        db.rpc('t998_get_operations_reference',{p_month:r.start}),
        window.OpsForecast.load(db,r.start,r.end,revisionSnapshot?{scoreBatches:revisionSnapshot.batches}:{}),
        rowsWork
      ]);
      if(reportResult.error)throw reportResult.error;if(reference.error)throw reference.error;
      const batches=M.latestBatches(batchRows);
      return {...score,batches,powerbiData,reports:reportResult.data||[],history:reference.data?.history||[],mapping:reference.data?.mapping||[]};
    })();state.monthLoads.set(month,work);
    const gen=state.gen||0;try{const data=await work;if((state.gen||0)===gen)state.monthCache.set(month,data);return data;}finally{if(state.monthLoads.get(month)===work)state.monthLoads.delete(month);}
  }
  // 總覽選「日」只讀當天；當月已讀過就直接用整月快取
  async function loadDay(date,force=false){
    const cached=!window.ScoreReadSource.enabled()&&!force;
    if(cached&&state.dayCache.has(date))return state.dayCache.get(date);
    const gen=state.gen||0;await loadDirectory();const r=S.range(date,'day'),monthStart=S.range(date,'month').start;
    const revisionSnapshot=await window.ScoreReadSource.load(db,window.OpsForecast.sampleStart(r.start),r.end);
    const revisionReport=revisionSnapshot?window.ScoreReadSource.within(revisionSnapshot,r.start,r.end):null;
    const batchWork=revisionReport?Promise.resolve(revisionReport.batches):paged('t998_score_import_batches','*',q=>q.eq('report_date',r.start),'report_date');
    const summaryLoad=!revisionReport&&summaryOn()?loadSummary(q=>q.eq('report_date',r.start)):null;summaryLoad?.catch(()=>{});
    const rowsWork=scoreWork(batchWork,revisionReport,summaryLoad);
    const [batchRows,reportResult,reference,powerbiData,score]=await Promise.all([
      batchWork,
      db.from('t998_operations_daily_reports').select('*').eq('record_date',r.start).order('record_date'),
      db.rpc('t998_get_operations_reference',{p_month:monthStart}),
      window.OpsForecast.load(db,r.start,r.end,revisionSnapshot?{scoreBatches:revisionSnapshot.batches}:{}),
      rowsWork
    ]);
    if(reportResult.error)throw reportResult.error;if(reference.error)throw reference.error;
    const batches=M.latestBatches(batchRows);
    const data={...score,batches,powerbiData,reports:reportResult.data||[],history:reference.data?.history||[],mapping:reference.data?.mapping||[]};
    if((state.gen||0)!==gen)return data;
    state.dayCache.set(date,data);while(state.dayCache.size>7)state.dayCache.delete(state.dayCache.keys().next().value);
    return data;
  }
  // 方案 A（2026-12-13）：正式設定開 scoreDailySummary 時，總覽改讀成績每日彙總（與儀表板相同），不下載整月逐單；
  // 彙總缺漏、過期、有重複鍵或特殊格式的批次只讀該批逐單，在前端彙總（OpsMetrics.summarizeRows，口徑相同）。
  const summaryOn=()=>window.CENTER_CONFIG?.features?.scoreDailySummary===true&&!window.ScoreReadSource.enabled();
  const SUMMARY_COLUMNS='batch_id,report_date,report_type,store_code,restaurant_name,ac,first_row,n,n_fa,d7_y,d7_n,d25_y,d25_n,late_y,late_n,qt_sum,qt_n,d7_sec,d7_time_n,d25_sec,d25_time_n';
  async function pagedBy(table,columns,filter,orders){
    const page=async offset=>{let q=filter(db.from(table).select(columns));for(const o of orders)q=q.order(o);const r=await q.range(offset,offset+999);if(r.error)throw r.error;return r.data||[];};
    const rows=await page(0);if(rows.length<1000)return rows;
    for(let offset=1000;;offset+=4000){const parts=await Promise.all([0,1,2,3].map(i=>page(offset+i*1000)));for(const part of parts){rows.push(...part);if(part.length<1000)return rows;}}
  }
  function loadSummary(filter){
    return Promise.all([
      pagedBy('t998_score_summary_batches','batch_id,imported_at,row_count,source_rows,dup_keys,irregular',filter,['report_date','batch_id']),
      pagedBy('t998_score_daily_summary',SUMMARY_COLUMNS,filter,['report_date','batch_id','first_row'])
    ]).then(([meta,rows])=>({meta,rows}));
  }
  async function summaryGroups(list,summaryLoad){
    let summary=null;try{summary=await summaryLoad;}catch(e){console.warn('成績彙總讀取失敗，改讀逐單明細',e?.message||e);}
    const meta=new Map((summary?.meta||[]).map(x=>[x.batch_id,x])),byBatch=new Map();
    for(const x of summary?.rows||[]){const g=byBatch.get(x.batch_id)||[];g.push(M.summaryRow(x));byBatch.set(x.batch_id,g);}
    // 對帳表相符但實收彙總列缺漏（n 合計≠批次筆數）也走逐單退路（同儀表板 21905f8）
    const fallback=list.filter(b=>!M.summaryUsable(meta.get(b.id),b,byBatch.get(b.id)||[])),fb=new Set(fallback.map(b=>b.id)),fallbackGroups=new Map();
    if(fallback.length){const rows=await paged('t998_score_import_rows','batch_id,row_number,store_code,restaurant_name,order_number,payload',q=>q.in('batch_id',fallback.map(b=>b.id)),'batch_id');
      for(const g of M.summarizeRows(M.scopeData({rows,batches:fallback}).rows,fallback)){const x=fallbackGroups.get(g.batch_id)||[];x.push(g);fallbackGroups.set(g.batch_id,x);}}
    return list.flatMap(b=>fb.has(b.id)?(fallbackGroups.get(b.id)||[]):(byBatch.get(b.id)||[]).sort((a,c)=>a.first_row-c.first_row));
  }
  // 成績：開彙總時回傳 {groups}，否則 {rows}（逐單）
  function scoreWork(batchWork,revisionReport,summaryLoad){
    return batchWork.then(batchRows=>{const list=M.latestBatches(batchRows),ids=list.map(b=>b.id);
      if(summaryLoad)return summaryGroups(list,summaryLoad).then(groups=>({groups}));
      return Promise.resolve(revisionReport?revisionReport.rows:ids.length?paged('t998_score_import_rows','batch_id,row_number,store_code,restaurant_name,order_number,payload',q=>q.in('batch_id',ids),'batch_id'):[]).then(rows=>({rows}));});
  }
  function scopeParts(parts){
    const data={};
    joinParts(data,parts);return M.scopeData(data);
  }
  // 各月合併：都是逐單就合併逐單；有任一月是彙總，逐單的月份先用 OpsMetrics.summarizeRows 彙總（與 build 內部同一做法）再合併
  function joinParts(data,parts){
    for(const key of ['batches','reports','history','mapping'])data[key]=parts.flatMap(p=>p[key]);
    if(parts.some(p=>p.groups))data.groups=parts.flatMap(p=>p.groups||M.summarizeRows(M.scopeData({rows:p.rows||[],batches:p.batches}).rows,p.batches));else data.rows=parts.flatMap(p=>p.rows||[]);
    data.powerbiData={history:parts.flatMap(p=>p.powerbiData.history),batches:parts.flatMap(p=>p.powerbiData.batches),reports:parts.flatMap(p=>p.powerbiData.reports||[])};
  }
  async function loadRange(r,force=false){
    const parts=await Promise.all(S.months(r.start,r.end).map(d=>loadMonth(d,force))),data={};
    joinParts(data,parts);return M.scopeData(data);
  }
  // 每日工時頁：只讀成績批次（判斷哪天有匯入成績）與每日紀錄，不讀成績明細（2026-12-11 美花選「整天判斷」）
  async function loadHoursMonth(date,force=false){
    const month=date.slice(0,7);if(!force&&state.hoursCache.has(month))return state.hoursCache.get(month);
    const gen=state.gen||0,r=S.range(date,'month');
    const [batchRows,reportResult]=await Promise.all([
      paged('t998_score_import_batches','id,report_date,report_type,imported_at',q=>q.gte('report_date',r.start).lte('report_date',r.end),'report_date'),
      db.from('t998_operations_daily_reports').select('*').gte('record_date',r.start).lte('record_date',r.end).order('record_date')
    ]);
    if(reportResult.error)throw reportResult.error;
    const data={batches:M.latestBatches(batchRows),reports:reportResult.data||[]};
    if((state.gen||0)===gen)state.hoursCache.set(month,data);return data;
  }
  async function loadHoursRange(r,force=false){
    // 測試用成績版本來源開著時，批次要從版本來源讀，沿用原本整月讀取
    if(window.ScoreReadSource.enabled())return loadRange(r,force);
    const parts=await Promise.all(S.months(r.start,r.end).map(d=>loadHoursMonth(d,force)));
    return {batches:parts.flatMap(p=>p.batches),reports:parts.flatMap(p=>p.reports)};
  }
  function model(date,p,data=state.cache){return M.buildHours({batches:data.batches,reports:data.reports,...S.range(date,p)});}
  function warnings(v,isDay,date){
    const list=xs=>xs.length>8?xs.slice(0,8).map(x=>x.slice(5)).join('、')+' 等 '+xs.length+' 天':xs.map(x=>x.slice(5)).join('、');
    // 畫面只留要人處理的缺漏／衝突；計算口徑說明（排除日期、暫估、截至今日、缺去年店）不顯示，Excel 匯出仍保留
    const EXPLAIN=/^(預估達成率已排除|預估達成率僅計算|尚未上傳 Power BI|預估未計入缺去年TC)/;
    const messages=v.forecastWarnings.filter(m=>!EXPLAIN.test(m));if(v.missingPairs.length)messages.push('尚缺另一份成績檔：'+v.missingPairs.map(x=>x.slice(5)).join('、'));
    if(v.missingHourDays.length)messages.push(isDay?'尚有 '+v.days.get(date).missingAreas+' 區未填工時':'尚有 '+v.missingHourDays.length+' 天工時未填完整');
    if(v.hoursWithoutScores.length)messages.push('有工時但尚無成績：'+v.hoursWithoutScores.map(x=>x.slice(5)).join('、'));
    if(v.invalidHourDays.length)messages.push('調出工時超過可用工時：'+v.invalidHourDays.map(x=>x.slice(5)).join('、'));
    if(v.missingBaselineDays.length)messages.push('去年 TC 缺少資料：'+v.missingBaselineDays.map(x=>x.slice(5)).join('、'));
    if(v.areas.has('?'))messages.push('有餐廳尚未設定區域');return messages;
  }
  function periodTitle(date,p){const r=S.range(date,p);return p==='day'?date:(p==='week'?S.weekLabel(date)+'　':'')+r.start+' ～ '+r.end;}
  function periodRecords(date,p,v){
    const days=[...v.days.values()],notes=days.filter(d=>String(d.report?.special_notes||'').trim()),excluded=days.filter(d=>d.report?.score_excluded);
    const list='<div class="ops-context-list">'+(excluded.length?'<div><b>不計成績</b>　'+excluded.map(d=>d.date.slice(5).replace('-','/')+(d.report?.special_notes?' '+escape(d.report.special_notes):'')).join('、')+'</div>':'')+(notes.length?notes.filter(d=>!d.report?.score_excluded).map(d=>'<div><b>'+d.date.slice(5).replace('-','/')+' 特殊事項</b>　'+escape(d.report.special_notes)+'</div>').join(''):'')+(!excluded.length&&!notes.length?'<div>本期尚無特殊事項</div>':'')+'</div>';
    const target=E('opsAnalysisSummary');if(!target)return;
    if(p!=='day'){target.innerHTML='<section class="ops-report-card"><h3>週期特殊事項</h3>'+list+'</section>';return;}
    const day=v.days.get(date),report=day?.report||{};
    target.innerHTML='<section class="ops-report-card ops-daily-context"><h3>當日成績設定</h3><label class="ops-exclude-switch"><input id="opsScoreExcluded" type="checkbox" role="switch" '+(report.score_excluded?'checked':'')+'><span class="ops-sw" aria-hidden="true"></span><span class="ops-sw-text"><b class="ops-sw-off">計入本日成績</b><b class="ops-sw-on">本日不計成績</b></span></label><label class="ops-note-field">當日特殊事項<textarea id="opsSpecialNotes" maxlength="2000" rows="3" placeholder="輸入當日特殊事項">'+escape(report.special_notes||'')+'</textarea></label><button id="opsSaveDailyContext" class="action-btn primary" type="button">儲存當日設定</button><div id="opsDailyContextStatus" class="ops-message" role="status"></div></section>';
    E('opsSaveDailyContext').onclick=async()=>{
      const excluded=E('opsScoreExcluded').checked,notes=E('opsSpecialNotes').value.trim(),status=E('opsDailyContextStatus');status.textContent='儲存中…';
      try{const exists=await db.from('t998_operations_daily_reports').select('record_date').eq('record_date',date).maybeSingle();if(exists.error)throw exists.error;const payload={score_excluded:excluded,special_notes:notes,updated_by:(await db.auth.getUser()).data.user?.id||null,updated_at:new Date().toISOString()};const saved=exists.data?await db.from('t998_operations_daily_reports').update(payload).eq('record_date',date):await db.from('t998_operations_daily_reports').insert({record_date:date,...payload});if(saved.error)throw saved.error;status.textContent='已儲存';await refresh(true);}catch(e){status.textContent='儲存失敗：'+e.message;}
    };
  }
  function valueInput(area,date,value){return '<input class="ops-area-hour" type="number" min="0" max="9999" step="0.25" inputmode="decimal" data-area="'+area+'" data-date="'+date+'" value="'+(value===null?'':value)+'" aria-label="'+escape(labels.get(area))+'總工時">';}
  function renderScores(date,v){
    const p=period(),day=v.days.get(date),isDay=p==='day',s=v.summary;
    E('opsPeriodLabel').textContent='工時　'+periodTitle(date,p);
    // 只顯示所選這天 ByDate／ByOrder 有沒有匯入（上傳統一在左下角「檔案上傳」）
    E('opsFileStatus').innerHTML='<div class="ops-import-line"><b>'+date+' 匯入</b>'+['ByDate','ByOrder'].map(type=>{const b=state.cache.batches.some(x=>x.report_date===date&&x.report_type===type);return '<span class="ops-import-chip '+(b?'ok':'no')+'">'+type+' '+(b?'✓ 已匯入':'尚未匯入')+'</span>';}).join('')+'</div>';
    const areaRows=[...M.areasForDate(S.range(date,p).start),...(v.areas.has('?')?[['?','未分類']]:[])];
    // 每日工時頁只留工時輸入；TC、FA、D7、D25 等成績看總覽或分析儀表板（2026-12-10 收斂重複畫面）
    E('opsAnalysisTable').innerHTML='<table class="ops-area-table ops-hours-only"><thead><tr><th>區域</th><th>總工時</th></tr></thead><tbody>'+areaRows.map(([a,label])=>{const hours=isDay?M.number(day?.report?.area_hours?.[a]):v.hourTotals.get(a)?.count?v.hourTotals.get(a).hours:null;return '<tr><th>'+label+'</th><td data-label="總工時">'+(isDay&&a!=='?'?valueInput(a,date,hours):fmt(hours,2))+'</td></tr>';}).join('')+'</tbody><tfoot><tr><th>合計</th><td data-label="總工時">'+fmt(s.totalHours,2)+'</td></tr></tfoot></table>';
    const report=day?.report;
    E('opsLaborAdjustments').innerHTML='<div class="ops-labor-grid"><label>合計總工時<output>'+fmt(s.totalHours,2)+'</output></label><label>調出工時'+(isDay?'<input id="opsTransferOut" type="number" min="0" max="9999" step="0.25" inputmode="decimal" value="'+(report?.transfer_out_hours??0)+'">':'<output>'+fmt(s.transferOut,2)+'</output>')+'</label><label>調入工時'+(isDay?'<input id="opsTransferIn" type="number" min="0" max="9999" step="0.25" inputmode="decimal" value="'+(report?.transfer_in_hours??0)+'">':'<output>'+fmt(s.transferIn,2)+'</output>')+'</label><label>實際工時<output>'+fmt(s.actualHours,2)+'</output></label></div>';
    bindHours();renderMonthHours(date);periodRecords(date,p,v);
  }
  function acWaitData(records,r,v){
    records=M.centerDelayRows(records);
    const acByStore=new Map();for(const ac of M.acAssignmentsForDate(r.start))for(const code of ac.stores)if(!M.NON_DELIVERY_STORES.has(code))acByStore.set(code,ac.name);
    const counts=new Map(M.acAssignmentsForDate(r.start).map(ac=>[ac.name,0]));
    for(const row of records){if(row.record_date<r.start||row.record_date>r.end||M.NON_DELIVERY_STORES.has(String(row.store_code)))continue;const name=acByStore.get(String(row.store_code));if(name)counts.set(name,(counts.get(name)||0)+1);}
    const ranked=[...counts].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
    const pending=new Map(),orders=new Map();
    for(const row of records){if(row.record_date<r.start||row.record_date>r.end||row.status==='completed')continue;const name=acByStore.get(String(row.store_code));if(name)pending.set(name,(pending.get(name)||0)+1);}
    // 等餐／TC 分母用有效單量：Power BI 為準（缺店用 DMS 補），尚未上傳 Power BI 的日子用 DMS；分子只算有單量的日期
    const scored=new Set(),waits=new Map();
    if(v)for(const day of v.days.values()){
      if(!day.tcComplete)continue;
      scored.add(day.date);
      for(const x of day.centerStoreTc){
        const name=acByStore.get(String(x.code));if(name)orders.set(name,(orders.get(name)||0)+x.tc);
      }
    }
    for(const row of records){if(!scored.has(row.record_date)||M.NON_DELIVERY_STORES.has(String(row.store_code)))continue;const name=acByStore.get(String(row.store_code));if(name)waits.set(name,(waits.get(name)||0)+1);}
    return ranked.map(([name,count])=>({name,count,pending:pending.get(name)||0,rate:orders.get(name)?(waits.get(name)||0)/orders.get(name):null}));
  }
  function acLineData(records,r){
    const acByStore=new Map();for(const ac of M.acAssignmentsForDate(r.start))for(const code of ac.stores)if(!M.NON_DELIVERY_STORES.has(code))acByStore.set(code,ac.name);
    const acStats=new Map(M.acAssignmentsForDate(r.start).map(ac=>[ac.name,{count:0,done:0}])),storeStats=new Map();
    for(const row of records){if(row.record_date<r.start||row.record_date>r.end||M.NON_DELIVERY_STORES.has(String(row.store_code)))continue;const code=String(row.store_code),name=acByStore.get(code);if(!name)continue;const done=Number(!!row.line_completed)+Number(!!row.signature_completed),a=acStats.get(name);a.count++;a.done+=done;const s=storeStats.get(code)||{store_code:code,restaurant_name:row.restaurant_name,ac:name,count:0,done:0};s.count++;s.done+=done;storeStats.set(code,s);}
    const acRates=[...acStats].map(([name,x])=>({name,count:x.count,rate:x.count?x.done/(x.count*2):null})).sort((a,b)=>a.rate===null?(b.rate===null?a.name.localeCompare(b.name):1):b.rate===null?-1:a.rate-b.rate||a.name.localeCompare(b.name));
    const expected=new Map();
    const end=typeof opsToday==='function'&&opsToday()<r.end?opsToday():r.end;
    for(const date of S.dates(r.start,end))for(const ac of M.acAssignmentsForDate(date)){
      expected.set(ac.name,(expected.get(ac.name)||0)+ac.stores.filter(code=>!M.NON_DELIVERY_STORES.has(code)).length);
    }
    for(const x of acRates)x.missing=Math.max(0,(expected.get(x.name)||0)-x.count);
    const worstStores=[...storeStats.values()].map(x=>({...x,rate:x.done/(x.count*2)})).filter(x=>x.rate<1).sort((a,b)=>a.rate-b.rate||a.store_code.localeCompare(b.store_code)).slice(0,3);
    return {acRates,worstStores};
  }
  function render(){
    if(!state.cache)return;const d=selectedDate(),p=period(),v=model(d,p),messages=warnings(v,p==='day',d),target=E('opsReportWarnings');target.textContent=messages.join('；');target.hidden=!messages.length;
    renderScores(d,v);
  }
  function monthHourRows(date,data=state.cache){
    const v=model(date,'month',data),rows=[['日期',...M.areasForDate(selectedDate()).map(([,n])=>n+'工時'),'合計總工時','調出工時','調入工時','實際工時']];
    for(const d of v.days.values())rows.push([d.date,...M.areasForDate(selectedDate()).map(([a])=>M.number(d.report?.area_hours?.[a])),d.hours,d.report?Number(d.report.transfer_out_hours):null,d.report?Number(d.report.transfer_in_hours):null,d.actualHours]);
    rows.push(['月合計',...M.areasForDate(selectedDate()).map(([a])=>v.hourTotals.get(a).count?v.hourTotals.get(a).hours:null),v.summary.totalHours,v.summary.transferOut,v.summary.transferIn,v.summary.actualHours]);return rows;
  }
  function renderMonthHours(date){const rows=monthHourRows(date);E('opsMonthHours').innerHTML='<h3>'+date.slice(0,7)+' 各區工時</h3><div class="ops-table-wrap"><table class="ops-month-hours"><thead><tr>'+rows[0].map(x=>'<th>'+x+'</th>').join('')+'</tr></thead><tbody>'+rows.slice(1).map(row=>'<tr><th>'+row[0]+'</th>'+row.slice(1).map(x=>'<td>'+fmt(x,2)+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';}
  function bindHours(){
    E('opsAnalysisTable').querySelectorAll('.ops-area-hour').forEach(input=>input.onchange=()=>{const hours=M.number(input.value);if(input.value!==''&&(hours===null||hours<0||hours>9999)){notify('工時請填入 0～9999');return;}queueSave({p_record_date:input.dataset.date,p_area_code:input.dataset.area,p_area_hours:hours});});
    for(const [id,param] of [['opsTransferOut','p_transfer_out'],['opsTransferIn','p_transfer_in']]){const input=E(id);if(input)input.onchange=()=>{const value=M.number(input.value)??0;if(value<0||value>9999){notify('調整工時請填入 0～9999');return;}queueSave({p_record_date:selectedDate(),[param]:value});};}
  }
  function queueSave(args){
    notify('儲存中…','scores');state.saveQueue=state.saveQueue.catch(()=>{}).then(async()=>{
      const r=await db.rpc('t998_save_operations_report',args);if(r.error)throw r.error;state.saveError=null;const row=r.data;
      for(const cache of [state.cache,state.monthCache.get(row.record_date.slice(0,7)),state.dayCache.get(row.record_date),state.hoursCache.get(row.record_date.slice(0,7))]){if(!cache)continue;const i=cache.reports.findIndex(x=>x.record_date===row.record_date);if(i>=0)cache.reports[i]=row;else cache.reports.push(row);}
      notify('已儲存');const focused=document.activeElement,key=focused?.dataset.area,id=focused?.id,value=focused?.value;render();const next=key?E('opsAnalysisTable').querySelector('[data-area="'+key+'"]'):(['opsTransferOut','opsTransferIn'].includes(id)?E(id):null);if(next&&state.context==='scores'){next.value=value;next.focus();}
    }).catch(e=>{state.saveError=e;notify('儲存失敗：'+e.message,'scores');});return state.saveQueue;
  }
  async function loadRecords(r){const [delay,line]=await Promise.all([paged('t998_delay_orders','*',q=>q.gte('record_date',r.start).lte('record_date',r.end)),paged('t998_line_signature_records','*',q=>q.gte('record_date',r.start).lte('record_date',r.end))]);return M.scopeData({delay,line});}
  async function refresh(force=false){
    const id=++state.request,d=selectedDate(),r=S.range(d,period());notify('讀取中…');
    try{const data=await loadHoursRange(r,force);if(id!==state.request)return;state.cache=data;notify('');render();}catch(e){if(id===state.request)notify(e.message);throw e;}
  }
  async function loadWeather(month,force=false){
    month=month.slice(0,7);if(state.weatherLoads.has(month))return state.weatherLoads.get(month);if(!force&&state.weather.has(month))return;
    const work=(async()=>{try{const result=await db.functions.invoke('t998-operations-weather',{body:{month:month+'-01'}});if(result.error||result.data?.error)throw new Error(result.data?.error||'天氣暫時無法讀取');state.weather.set(month,result.data);state.weatherError.delete(month);}catch(e){state.weatherError.set(month,e.message);}})();state.weatherLoads.set(month,work);try{await work;}finally{state.weatherLoads.delete(month);}
  }
  async function loadWeatherRange(r,force=false){await Promise.all(S.months(r.start,r.end).map(d=>loadWeather(d,force)));}
  function weatherRow(date,city){return state.weather.get(date.slice(0,7))?.rows?.find(x=>x.date===date&&x.city===city);}
  function weatherText(row){if(!row)return '尚無天氣資料';if(['pending','missing','unavailable'].includes(row.status))return {pending:'尚未公布',missing:'無觀測資料',unavailable:'連線暫時無法使用'}[row.status];return row.trace?'微量降雨':row.precipitation===null?'雨量缺值':row.precipitation>0?'有降雨':'未測得降雨';}
  const weatherValue=row=>{if(!row||!['observed','partial'].includes(row.status))return '';const values=[];if(row.temperature!==null)values.push('均溫 '+fmt(row.temperature,1)+' °C');if(row.trace)values.push('雨量 微量');else if(row.precipitation!==null)values.push('日雨量 '+fmt(row.precipitation,1)+' mm');return values.join(' ／ ');};
  async function findRestaurant(inputId,chooseUnique=true){
    await loadDirectory();const input=E(inputId),code=input.value.trim().replace(/\D/g,'').slice(0,3),list=E(inputId+'Choices'),name=E(inputId+'Name');input.value=code;
    if(!code){name.textContent='';list.replaceChildren();return null;}
    const matches=state.stores.filter(s=>M.storeInScope(s.store_code,opsToday(),s.restaurant_name)&&s.store_code.startsWith(code)),selected=matches.find(s=>s.store_code===code)||(chooseUnique&&matches.length===1?matches[0]:null);
    if(selected){input.value=selected.store_code;name.textContent=selected.restaurant_name;list.replaceChildren();return selected;}
    name.textContent=matches.length?'請選擇餐廳':'查無此店號';list.innerHTML=matches.map(s=>'<button type="button" data-store-code="'+s.store_code+'">'+s.store_code+'　'+escape(s.restaurant_name)+'</button>').join('');
    list.querySelectorAll('button').forEach(b=>b.onclick=async()=>{input.value=b.dataset.storeCode;await findRestaurant(inputId);if(inputId==='opsLineStore')await fillLineState(input.value);});return null;
  }
  async function fillLineState(code,date=opsToday()){
    const r=await db.from('t998_line_signature_records').select('line_completed,signature_completed').eq('record_date',date).eq('store_code',code).maybeSingle();if(E('opsLineStore').value!==code)return;if(r.error){E('opsLineMessage').textContent=r.error.message;return;}opsSetToggle('opsLineMark',!!r.data?.line_completed);opsSetToggle('opsSignMark',!!r.data?.signature_completed);
  }
  window.opsFindRestaurant=findRestaurant;
  for(const id of ['opsDelayStore','opsLineStore'])E(id).oninput=async()=>{if(id==='opsLineStore'){opsSetToggle('opsLineMark',false);opsSetToggle('opsSignMark',false);}try{const store=await findRestaurant(id);if(store&&id==='opsLineStore')await fillLineState(store.store_code);}catch(e){E(id+'Name').textContent=e.message;}};
  window.opsLoadDailyAnalytics=()=>{state.context='scores';invalidate();return refresh(true);};
  // 成績或 TC 匯入後清掉總覽的月／日快取，回總覽時重讀
  function invalidate(){state.gen=(state.gen||0)+1;state.monthCache.clear();state.dayCache.clear();state.monthLoads.clear();state.hoursCache.clear();}
  // 總覽頁用：與匯總資料同一套計算，只回傳資料不渲染（UI 改版第 2 步）
  async function overview(date,p='day',retry=0){
    const gen=state.gen||0;
    if(!state.catalog.size)await loadDirectory();
    const r=S.range(date,p),useDay=p==='day'&&(window.ScoreReadSource.enabled()||!state.monthCache.has(date.slice(0,7)));
    // 天氣和成績、紀錄同時讀（原本等成績讀完才開始讀天氣）
    // 總覽畫面沒有顯示天氣：天氣照樣在背景讀（給其他頁用），不擋 KPI（2026-12-13 方案 A）
    loadWeatherRange(r).catch(()=>{});
    const [data,records]=await Promise.all([useDay?loadDay(date).then(x=>scopeParts([x])):loadRange(r),loadRecords(r)]);
    // 讀取途中有匯入（快取已清），這份是舊資料：重讀再回傳（最多重讀 3 次）
    if((state.gen||0)!==gen&&retry<3)return overview(date,p,retry+1);
    const v=M.build({...data,mapping:new Map(data.mapping.map(x=>[M.clean(x.restaurant_name),x.area_code])),catalog:state.catalog,...r});
    const acStoreCodes=new Set(M.acAssignmentsForDate(r.start).flatMap(ac=>ac.stores).filter(code=>!M.NON_DELIVERY_STORES.has(code)));
    const acOf=new Map();for(const ac of M.acAssignmentsForDate(r.start))for(const code of ac.stores)acOf.set(code,ac.name);
    const delayRank=S.delayRanking(records.delay.filter(x=>acStoreCodes.has(String(x.store_code))),r.start,r.end);
    const types=new Set([...v.days.values()].flatMap(day=>[...day.types]));
    const line=acLineData(records.line,r);
    return {range:r,summary:v.summary,hasScores:[...v.days.values()].some(day=>day.tcSource&&!day.scoreExcluded),provisionalDays:v.provisionalDays,
      types:{ByOrder:types.has('ByOrder'),ByDate:types.has('ByDate')},
      acWait:acWaitData(records.delay,r,v),delayTop:delayRank.top.map(x=>({...x,ac:acOf.get(String(x.store_code))||''})),delayTiedOthers:delayRank.tiedOthers,
      acLine:line.acRates,lineWorst:line.worstStores,
      lineRegistered:records.line.filter(x=>acStoreCodes.has(String(x.store_code))).length,lineExpected:acStoreCodes.size,
      weather:M.BUSINESS.weatherCities.map(city=>{const row=weatherRow(date,city);return {city,text:weatherText(row),value:weatherValue(row)};})};
  }
  // 同一日期、同一期間的總覽同一時間只讀一次（登入、切頁時 showAdminMode 可能連續觸發多次）
  const overviewLoads=new Map();
  function overviewOnce(date,p='day'){
    const key=(state.gen||0)+'|'+date+'|'+p;if(overviewLoads.has(key))return overviewLoads.get(key);
    const work=overview(date,p).finally(()=>{if(overviewLoads.get(key)===work)overviewLoads.delete(key);});overviewLoads.set(key,work);return work;
  }
  window.OpsReport={readRows:paged,directory:loadDirectory,fillLineState,overview:overviewOnce,invalidate,open:(context,force=true)=>{state.context=context;return refresh(force);}};
})();

