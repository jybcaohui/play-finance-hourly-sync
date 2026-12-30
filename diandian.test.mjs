import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countTable, prepareQueue, reviewQueue } from './diandian.mjs'

const midnight=Date.parse('2026-12-31T00:00:00+08:00')
const row=(index,observedAt,extra={})=>({
  name:'Rupee Loan '+index,kind:'removed',observedAt,
  link:'https://app.diandian.com/app/sample'+index+'/googleplay?market=11&country=101',
  ...extra,
})

test('carry candidates forward without exceeding the remaining page reads',async()=>{
  const same=row(1,midnight-3600000)
  const tried=row(2,midnight-3500000,{lastAttemptAt:midnight})
  const older=[same,tried]
  const rows=[same,row(3,midnight+60000),row(4,midnight+120000)]
  assert.deepEqual(countTable(rows,midnight),{today:2,evening:1})
  const queue=prepareQueue(older,[{rows}],[])
  assert.deepEqual(queue,[same,tried,rows[1],rows[2]])
  let reads=0
  const first=await reviewQueue(queue,()=>reads<2,async(item)=>{
    reads++
    return {...item,id:'com.app.candidate'+reads}
  })
  assert.equal(reads,2)
  assert.deepEqual(first.deferred,[rows[1],rows[2]])
  const alreadySeen=[same.kind+'|'+same.link.split('?')[0]+'|'+same.observedAt]
  const next=prepareQueue(first.deferred,[{rows:[same,rows[2]]}],alreadySeen)
  assert.deepEqual(next,[rows[1],rows[2]])
})

test('provider refusal preserves remaining work and known packages cost no reads',async()=>{
  const first=row(1,midnight)
  const second=row(2,midnight+1000)
  const ready=row(3,midnight+2000,{id:'com.app.ready'})
  let reads=0
  const refusal=new Error('access denied')
  const result=await reviewQueue([first,second,ready],()=>true,async()=>{
    reads++
    throw refusal
  })
  assert.equal(reads,1)
  assert.equal(result.error,refusal)
  assert.deepEqual(result.candidates,[ready])
  assert.equal(result.deferred[0].link,first.link)
  assert.ok(result.deferred[0].lastAttemptAt>=0)
  assert.deepEqual(result.deferred[1],second)
})
