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

async function readTable(context,kind){
 const mode=kind==='listed'?0:1
 const url=new URL('/rank/line-11-'+mode+'-1-101-2-3-0',origin)
 url.search=new URLSearchParams({time:start+'-'+until,order:'1',upkind:mode?'':'1',name:'',count:'',percent:''})
 const page=await context.newPage()
 try {
  const response=await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:45000})
  if(!response?.ok())throw Error('页面返回 HTTP '+response?.status())
  const seen=new Map()
  let total=null
  for(let index=0;index<12;index++){
   await page.waitForFunction(()=>/个应用|登录后可查看真实数据|暂无权限/.test(document.body.innerText),null,{timeout:20000})
   await page.waitForTimeout(index===0?6500:2000)
   const current=await page.evaluate(({day,path,kind})=>{
    const body=document.body.innerText
    const count=body.split('\n').find(l=>/^\d+\s*个应用$/.test(l.trim()))?.match(/\d+/)?.[0]
    const rows=[...new Map([...document.querySelectorAll('a[href*="/app/"][href*="/googleplay"]')]
      .filter(a=>a.innerText.trim()&&a.origin===location.origin)
      .map(a=>[a.href,{link:a.href,name:a.innerText.trim()}])).values()]
    const dates=body.split('\n').filter(line=>line.startsWith(day+' ')).length
    const query=new URLSearchParams(location.search)
    return {valid:location.pathname===path&&document.title.includes('Google Play印度区财务')&&
      !/登录后可查看真实数据|暂无权限/.test(body)&&query.get('time')?.startsWith(String(Date.parse(day+'T00:00:00+08:00'))+'-')&&
      (kind!=='listed'||query.get('upkind')==='1'),count:count===undefined?null:Number(count),dates,rows,empty:body.includes('暂无数据')}
   },{day,path:url.pathname,kind})
   if(!current.valid||current.count===null||current.dates!==current.rows.length||
      (total!==null&&current.count!==total)||(!current.count&&!current.empty))
     throw Error('页面未登录、筛选不匹配或记录不完整')
   total=current.count
   const previousSize=seen.size
   for(const row of current.rows)seen.set(row.link,row)
   if(seen.size===total)return {total,rows:[...seen.values()]}
   if(seen.size===previousSize||seen.size>total)throw Error('分页未前进')
   const next=page.locator('button.btn-next:not([disabled]), [aria-label="Next Page"]:not([aria-disabled="true"])')
   if(await next.count()!==1)throw Error('无法确认全部分页')
   await next.click({timeout:5000})
  }
  throw Error('超过分页核查上限')
 } finally {await page.close()}
}
async function resolvePackage(context,row,kind){
 const source=new URL(row.link)
 if(source.origin!==origin||!/^\/app\/[\w-]+\/googleplay$/.test(source.pathname))return null
 source.search=new URLSearchParams({market:11,country:101})
 const page=await context.newPage()
 try {
  await page.goto(source.href,{waitUntil:'domcontentloaded',timeout:18000})
  await page.waitForFunction(()=>document.querySelector('a[href*="play.google.com/store/apps/details"]'),null,{timeout:10000})
  const ids=await page.evaluate(()=>[...new Set([...document.querySelectorAll('a[href*="play.google.com/store/apps/details"]')]
    .flatMap(a=>{const u=new URL(a.href);return u.origin==='https://play.google.com'&&u.pathname==='/store/apps/details'?[u.searchParams.get('id')]:[]}))])
  if(ids.length!==1||!ids[0]||!/^[a-zA-Z][\w]*(?:\.[\w]+)+$/.test(ids[0]))return null
  return {id:ids[0],name:row.name,kind,link:source.href}
 } catch {return null}
 finally {await page.close()}
}
try{
 const storageState=JSON.parse(process.env.DIANDIAN_SESSION||'null')
 delete process.env.DIANDIAN_SESSION
 if(!storageState||!output)throw Error('未配置邮箱会话')
 browser=await chromium.launch({headless:true,channel:'chrome'})
 const context=await browser.newContext({timezoneId,storageState})
 const receipt={day,counts:{},candidates:[],unresolved:0}
 for(const kind of ['listed','removed']){
  stage=kind==='listed'?'读取上架监控':'读取下架监控'
  let table=await readTable(context,kind)
  if(!table.total)table=await readTable(context,kind)
  receipt.counts[kind]=table.total
  const matches=table.rows.filter(row=>keywords.test(row.name.replace(/\s/gu,'')))
  const room=20-receipt.candidates.length
  receipt.unresolved+=Math.max(0,matches.length-room)
  for(let i=0;i<Math.min(room,matches.length);i+=4){
   const resolved=await Promise.all(matches.slice(i,Math.min(i+4,room)).map(row=>resolvePackage(context,row,kind)))
   for(const item of resolved)if(item)receipt.candidates.push(item);else receipt.unresolved++
  }
 }
 if(!receipt.counts.listed&&!receipt.counts.removed)throw Error('两张表均为空，无法确认会话有效')
 await writeFile(output,JSON.stringify(receipt),{mode:0o600})
 console.log(JSON.stringify({day,counts:receipt.counts,candidates:receipt.candidates.length,unresolved:receipt.unresolved}))
}catch(error){
 console.error('点点核查失败（'+stage+'）：'+(error.name==='TimeoutError'?'页面加载超时':'未能核实会话或表格完整性'))
 process.exitCode=1
}finally{await browser?.close()}
