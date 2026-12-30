import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const origin='https://app.diandian.com'
const timezoneId='Asia/Shanghai'
const keywords=/loan|credit|personal|creditline|cred|rupee/i
const dayOf=timestamp=>new Intl.DateTimeFormat('sv-SE',{timeZone:timezoneId,year:'numeric',month:'2-digit',day:'2-digit'}).format(timestamp)
const rowKey=row=>row.kind+'|'+row.link.split('?')[0]+'|'+row.observedAt
const kinds=['listed','removed']
let stage='读取会话'
let browser
class TableReadError extends Error {}
const diagnostic=error=>error instanceof TableReadError?error.message:
 error.name==='TimeoutError'?'页面加载超时':'浏览器读取失败'
const maxReads=Number(process.env.DIANDIAN_MAX_READS)
const endAt=Number(process.env.DIANDIAN_END_AT)
let reads=0
function spendRead(){
 if(Date.now()>=endAt)throw new TableReadError('本次白天核查时段已结束')
 if(reads>=maxReads)throw new TableReadError('已达到本轮页面读取上限')
 reads++
}
function stopIfRestricted(page){
 if(new URL(page.url()).pathname.startsWith('/banuser/'))
  throw new TableReadError('点点限制了当前会话访问')
}
const accessBlocked=error=>/限制了当前会话|需要重新登录|不能读取|核查时段|读取上限|HTTP (401|403|429)/.test(diagnostic(error))

async function readTable(context,kind,start,until){
 const mode=kind==='listed'?0:1
 const url=new URL('/rank/line-11-'+mode+'-1-101-2-3-0',origin)
 url.search=new URLSearchParams({time:start+'-'+until,order:'1',upkind:mode?'':'1',name:'',count:'',percent:''})
 const page=await context.newPage()
 const seen=new Map()
 try {
  spendRead()
  const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:45000})
  if(!response?.ok())throw new TableReadError('页面返回 HTTP '+(response?.status()||'未知'))
  let total=null
  for(let index=0;index<12;index++){
   await page.waitForFunction(()=>/个应用|登录后可查看真实数据|暂无权限/.test(document.body.innerText),null,{timeout:20000})
   await page.waitForTimeout(index===0?6500:2000)
   const current=await page.evaluate(({start,until,path,kind})=>{
    const body=document.body.innerText
    const restricted=location.pathname.startsWith('/banuser/')
    const count=body.split('\n').find(l=>/^\d+\s*个应用$/.test(l.trim()))?.match(/\d+/)?.[0]
    const rows=[...new Map([...document.querySelectorAll('a[href*="/app/"][href*="/googleplay"]')]
      .filter(a=>a.innerText.trim()&&a.origin===location.origin)
      .map(a=>[a.href,{link:a.href,name:a.innerText.trim()}])).values()]
    const dates=body.split('\n').map(line=>line.trim()).filter(line=>/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(line))
      .map(line=>Date.parse(line.replace(' ','T')+'+08:00'))
    const query=new URLSearchParams(location.search)
    return {restricted,loginRequired:/登录后可查看真实数据|请先登录/.test(body),unavailable:body.includes('暂无权限'),
      valid:location.pathname===path&&document.title.includes('Google Play印度区财务')&&
      query.get('time')===start+'-'+until&&
      (kind!=='listed'||query.get('upkind')==='1'),count:count===undefined?null:Number(count),dates,rows,empty:body.includes('暂无数据')}
   },{start,until,path:url.pathname,kind})
   if(current.restricted)throw new TableReadError('点点限制了当前会话访问')
   if(current.loginRequired)throw new TableReadError('需要重新登录')
   if(current.unavailable)throw new TableReadError('当前账号不能读取此表')
   if(!current.valid)throw new TableReadError('日期、地区或分类筛选未确认')
   if(current.count===null||current.dates.length!==current.rows.length||
      current.dates.some(time=>!Number.isSafeInteger(time)||time<start||time>until)||
      (total!==null&&current.count!==total)||(!current.count&&!current.empty))
     throw new TableReadError('表格条数或日期未对齐：显示 '+current.count+'，日期 '+current.dates.length+'，包链接 '+current.rows.length)
   total=current.count
   const previousSize=seen.size
   for(const [i,row] of current.rows.entries()){
    const item={...row,kind,observedAt:current.dates[i]}
    seen.set(rowKey(item),item)
   }
   if(seen.size===total)return {total,rows:[...seen.values()]}
   if(seen.size===previousSize||seen.size>total)throw new TableReadError('分页未前进：已读 '+seen.size+' / '+total)
   const next=page.locator('button.btn-next, [aria-label="Next Page"], [aria-label="下一页"], li.ant-pagination-next button')
     .filter({visible:true})
   if(await next.count()!==1||!await next.isEnabled())throw new TableReadError('无法确认下一页：已读 '+seen.size+' / '+total)
   spendRead()
   await next.click({timeout:5000})
  }
  throw new TableReadError('超过分页核查上限')
 } catch(error){
  try{stopIfRestricted(page)}catch(restriction){error=restriction}
  error.partial=[...seen.values()]
  throw error
 }
 finally {await page.close()}
}
async function readConfirmedTable(context,kind,start,until){
 try{
  const first=await readTable(context,kind,start,until)
  if(first.total)return first
 }catch(error){
  const cause=diagnostic(error)
  if(accessBlocked(error)||error.partial?.length)throw error
  console.warn('点点'+kind+'读取重试：'+cause)
 }
 return readTable(context,kind,start,until)
}
async function resolvePackage(context,row){
 const source=new URL(row.link)
 if(source.origin!==origin||!/^\/app\/[\w-]+\/googleplay$/.test(source.pathname))return null
 source.search=new URLSearchParams({market:11,country:101})
 const page=await context.newPage()
 try {
  spendRead()
  const response=await page.goto(source.href,{waitUntil:'domcontentloaded',timeout:18000})
  if([401,403,429].includes(response?.status()))
   throw new TableReadError('点点详情返回 HTTP '+response.status())
  await page.waitForFunction(()=>document.querySelector('a[href*="play.google.com/store/apps/details"]'),null,{timeout:10000})
  const ids=await page.evaluate(()=>[...new Set([...document.querySelectorAll('a[href*="play.google.com/store/apps/details"]')]
    .flatMap(a=>{const u=new URL(a.href);return u.origin==='https://play.google.com'&&u.pathname==='/store/apps/details'?[u.searchParams.get('id')]:[]}))])
  if(ids.length!==1||!ids[0]||!/^[a-zA-Z][\w]*(?:\.[\w]+)+$/.test(ids[0]))return null
  return {...row,id:ids[0],link:source.href}
 } catch(error){
  stopIfRestricted(page)
  if(error instanceof TableReadError)throw error
  return null
 }
 finally {await page.close()}
}
export function prepareQueue(pending,tables,seen){
 const reviewed=new Set(seen)
 const rows=new Map()
 for(const item of [...pending,...tables.flatMap(table=>table.rows)]){
  const key=rowKey(item)
  if(!reviewed.has(key)&&keywords.test(item.name.replace(/\s/gu,''))&&!rows.has(key))rows.set(key,item)
 }
 return [...rows.values()].sort((a,b)=>(a.lastAttemptAt||a.observedAt)-(b.lastAttemptAt||b.observedAt)||
  a.observedAt-b.observedAt)
}

export function countTable(rows,dayStart){
 const today=rows.filter(row=>row.observedAt>=dayStart).length
 return {today,evening:rows.length-today}
}

export async function reviewQueue(rows,canRead,resolve){
 const candidates=[],deferred=[]
 let error=null
 for(const row of rows){
  const attempt=candidates.length<20&&!row.id&&!error&&canRead()
  try{
   if(candidates.length<20&&row.id){candidates.push(row);continue}
   const item=attempt?await resolve(row):null
   if(item)candidates.push(item)
   else deferred.push(attempt?{...row,lastAttemptAt:Date.now()}:row)
  }catch(cause){
   deferred.push({...row,lastAttemptAt:Date.now()})
   error=cause
  }
 }
 return {candidates,deferred,error}
}

async function main(){
 const until=Date.now(),day=dayOf(until),dayStart=Date.parse(day+'T00:00:00+08:00')
 const output=process.argv[2],planFile=process.argv[3]
 const plan=planFile?JSON.parse(await readFile(planFile,'utf8')):{day,windowStart:dayStart,queue:[],seen:[]}
 const {windowStart}=plan
 const receipt={day,windowStart,counts:{listed:0,removed:0},backfillCounts:{listed:0,removed:0},
  candidates:[],deferred:plan.queue,unresolved:0,tableFailures:[...kinds],detailFailed:false}
 const tables=[]
 let error=null
 try{
  const storageState=JSON.parse(process.env.DIANDIAN_SESSION||'null')
  delete process.env.DIANDIAN_SESSION
  if(!storageState||!output)throw new TableReadError('未配置邮箱会话')
  if(plan.day!==day||![dayStart,dayStart-385*60000].includes(windowStart)||
     !Number.isInteger(maxReads)||maxReads<2||maxReads>6||!Number.isFinite(endAt)||Date.now()>=endAt)
   throw new TableReadError('未获得有效的白天访问时段')
  const {chromium}=await import('playwright-core')
  browser=await chromium.launch({headless:true,channel:'chrome'})
  const context=await browser.newContext({timezoneId,storageState})
  const addRows=(kind,rows)=>{
   tables.push({rows})
   const counts=countTable(rows,dayStart)
   receipt.counts[kind]=counts.today
   receipt.backfillCounts[kind]=counts.evening
  }
  for(const kind of kinds){
   stage=kind==='listed'?'读取上架监控':'读取下架监控'
   try{
    const table=await readConfirmedTable(context,kind,windowStart,until)
    addRows(kind,table.rows)
    receipt.tableFailures=receipt.tableFailures.filter(failed=>failed!==kind)
   }catch(cause){
    error=cause
    if(cause.partial?.length)addRows(kind,cause.partial)
    console.error('点点核查失败（'+stage+'）：'+diagnostic(cause))
    if(accessBlocked(cause))break
   }
  }
  if(!receipt.tableFailures.length&&tables.every(table=>!table.rows.length)){
   receipt.tableFailures=[...kinds]
   error=new TableReadError('两张表均为空，无法确认会话有效')
  }
  stage='核对候选包名'
  const queue=prepareQueue(plan.queue,tables,plan.seen)
  const review=await reviewQueue(queue,()=>!error&&reads<maxReads&&Date.now()<endAt,row=>resolvePackage(context,row))
  receipt.candidates=review.candidates
  receipt.deferred=review.deferred
  if(review.error){error=review.error;receipt.detailFailed=true}
 }catch(cause){error=cause}
 finally{
  await browser?.close()
  await writeFile(output,JSON.stringify(receipt),{mode:0o600})
 }
 console.log(JSON.stringify({day,counts:receipt.counts,backfill:plan.backfillDay,
  backfillCounts:receipt.backfillCounts,candidates:receipt.candidates.length,
  deferred:receipt.deferred.length,tableFailures:receipt.tableFailures,pageReads:reads}))
 if(error){
  console.error('点点核查未完全完成：'+diagnostic(error))
  process.exitCode=1
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main()
