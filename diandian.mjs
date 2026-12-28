import { writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const origin='https://app.diandian.com'
const timezoneId='Asia/Shanghai'
const keywords=/loan|credit|personal|creditline|cred|rupee/i
const until=Date.now()
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:timezoneId,year:'numeric',month:'2-digit',day:'2-digit'}).format(until)
const start=Date.parse(day+'T00:00:00+08:00')
const output=process.argv[2]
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

async function readTable(context,kind){
 const mode=kind==='listed'?0:1
 const url=new URL('/rank/line-11-'+mode+'-1-101-2-3-0',origin)
 url.search=new URLSearchParams({time:start+'-'+until,order:'1',upkind:mode?'':'1',name:'',count:'',percent:''})
 const page=await context.newPage()
 try {
  spendRead()
  const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:45000})
  if(!response?.ok())throw new TableReadError('页面返回 HTTP '+(response?.status()||'未知'))
  const seen=new Map()
  let total=null
  for(let index=0;index<12;index++){
   await page.waitForFunction(()=>/个应用|登录后可查看真实数据|暂无权限/.test(document.body.innerText),null,{timeout:20000})
   await page.waitForTimeout(index===0?6500:2000)
   const current=await page.evaluate(({day,path,kind})=>{
    const body=document.body.innerText
    const restricted=location.pathname.startsWith('/banuser/')
    const count=body.split('\n').find(l=>/^\d+\s*个应用$/.test(l.trim()))?.match(/\d+/)?.[0]
    const rows=[...new Map([...document.querySelectorAll('a[href*="/app/"][href*="/googleplay"]')]
      .filter(a=>a.innerText.trim()&&a.origin===location.origin)
      .map(a=>[a.href,{link:a.href,name:a.innerText.trim()}])).values()]
    const dates=body.split('\n').filter(line=>line.startsWith(day+' ')).length
    const query=new URLSearchParams(location.search)
    return {restricted,loginRequired:/登录后可查看真实数据|请先登录/.test(body),unavailable:body.includes('暂无权限'),
      valid:location.pathname===path&&document.title.includes('Google Play印度区财务')&&
      query.get('time')?.startsWith(String(Date.parse(day+'T00:00:00+08:00'))+'-')&&
      (kind!=='listed'||query.get('upkind')==='1'),count:count===undefined?null:Number(count),dates,rows,empty:body.includes('暂无数据')}
   },{day,path:url.pathname,kind})
   if(current.restricted)throw new TableReadError('点点限制了当前会话访问')
   if(current.loginRequired)throw new TableReadError('需要重新登录')
   if(current.unavailable)throw new TableReadError('当前账号不能读取此表')
   if(!current.valid)throw new TableReadError('日期、地区或分类筛选未确认')
   if(current.count===null||current.dates!==current.rows.length||
      (total!==null&&current.count!==total)||(!current.count&&!current.empty))
     throw new TableReadError('表格条数未对齐：显示 '+current.count+'，日期 '+current.dates+'，包链接 '+current.rows.length)
   total=current.count
   const previousSize=seen.size
   for(const row of current.rows)seen.set(row.link,row)
   if(seen.size===total)return {total,rows:[...seen.values()]}
   if(seen.size===previousSize||seen.size>total)throw new TableReadError('分页未前进：已读 '+seen.size+' / '+total)
   const next=page.locator('button.btn-next, [aria-label="Next Page"], [aria-label="下一页"], li.ant-pagination-next button')
     .filter({visible:true})
   if(await next.count()!==1||!await next.isEnabled())throw new TableReadError('无法确认下一页：已读 '+seen.size+' / '+total)
   spendRead()
   await next.click({timeout:5000})
  }
  throw new TableReadError('超过分页核查上限')
 } catch(error){stopIfRestricted(page);throw error}
 finally {await page.close()}
}
async function readConfirmedTable(context,kind){
 try{
  const first=await readTable(context,kind)
  if(first.total)return first
 }catch(error){
  const cause=diagnostic(error)
  if(/限制了当前会话|需要重新登录|不能读取|核查时段|读取上限|HTTP (401|403|429)/.test(cause))throw error
  console.warn('点点'+kind+'读取重试：'+cause)
 }
 return readTable(context,kind)
}
async function resolvePackage(context,row,kind){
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
  return {id:ids[0],name:row.name,kind,link:source.href}
 } catch(error){
  stopIfRestricted(page)
  if(error instanceof TableReadError)throw error
  return null
 }
 finally {await page.close()}
}
try{
 const storageState=JSON.parse(process.env.DIANDIAN_SESSION||'null')
 delete process.env.DIANDIAN_SESSION
 if(!storageState||!output)throw new TableReadError('未配置邮箱会话')
 if(!Number.isInteger(maxReads)||maxReads<2||maxReads>6||!Number.isFinite(endAt)||Date.now()>=endAt)
  throw new TableReadError('未获得有效的白天访问时段')
 browser=await chromium.launch({headless:true,channel:'chrome'})
 const context=await browser.newContext({timezoneId,storageState})
 const receipt={day,counts:{},candidates:[],unresolved:0}
 const matches=[]
 for(const kind of ['listed','removed']){
  stage=kind==='listed'?'读取上架监控':'读取下架监控'
  const table=await readConfirmedTable(context,kind)
  receipt.counts[kind]=table.total
  for(const row of table.rows)if(keywords.test(row.name.replace(/\s/gu,'')))matches.push({row,kind})
 }
 if(!receipt.counts.listed&&!receipt.counts.removed)throw new TableReadError('两张表均为空，无法确认会话有效')
 stage='核对候选包名'
 for(const {row,kind} of matches){
  const item=reads<maxReads&&Date.now()<endAt?await resolvePackage(context,row,kind):null
  if(item)receipt.candidates.push(item);else receipt.unresolved++
 }
 await writeFile(output,JSON.stringify(receipt),{mode:0o600})
 console.log(JSON.stringify({day,counts:receipt.counts,candidates:receipt.candidates.length,unresolved:receipt.unresolved,pageReads:reads}))
}catch(error){
 console.error('点点核查失败（'+stage+'）：'+diagnostic(error))
 process.exitCode=1
}finally{await browser?.close()}
