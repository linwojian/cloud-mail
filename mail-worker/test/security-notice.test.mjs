import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sendSecurityNotice} from '../src/service/security-notice.mjs'
const env = { SECURITY_NOTICE_TO:'owner@example.com', SECURITY_NOTICE_FROM:'notice@example.net', SECURITY_NOTICE_DOMAIN:'mail.example.net' }
const event = {sender:'noreply@apple.com', recipient:'account@mail.example.net', subject:'Verify your email address 123456 https://iforgot.apple.com/private', ownerMailbox:true}
const testSend = async (opts={}) => {
 const sent=[]
 const result=await sendSecurityNotice({env, ...event, ...opts, send:async data=>sent.push(data), log:()=>{}})
 return {result,sent}
}
test('disabled configuration is silent', async()=>assert.deepEqual(await testSend({env:{}}),{result:'disabled',sent:[]}))
test('notice contains only fixed text and configured addresses', async()=>{
 const {result,sent}=await testSend()
 assert.equal(result,'sent')
 assert.equal(sent.length,1)
 assert.deepEqual(sent[0], {from:'notice@example.net',to:'owner@example.com',subject:'[Cloud Mail] Apple security notice',text:'An Apple security-related message arrived in your Cloud Mail inbox. Open your authenticated Cloud Mail inbox to review it yourself.'})
 assert.doesNotMatch(JSON.stringify(sent[0]),/123456|iforgot|account@mail|Verify your email/)
})
test('skips different domain, non-owner account and non-Apple sender', async()=>{
 for(const opts of [{recipient:'account@elsewhere.net'}, {ownerMailbox:false}, {sender:'noreply@apple.com.evil.net'}, {subject:'New music releases'}]){
  assert.deepEqual(await testSend(opts),{result:'skipped',sent:[]})
 }
})
test('recognizes Chinese and Apple subdomain messages without exporting the subject', async()=>{
 const {result,sent}=await testSend({sender:'no_reply@email.apple.com',subject:'驗證你的電郵地址'})
 assert.equal(result,'sent')
 assert.equal(sent[0].subject,'[Cloud Mail] Apple security notice')
})
test('transport failure is isolated and logs contain no secrets',async()=>{
 const logs=[]
 const result=await sendSecurityNotice({env,...event,send:async()=>{throw new Error('SECRET URL 123456')},log:s=>logs.push(s)})
 assert.equal(result,'failed')
 assert.deepEqual(logs,['[SecurityNotice] delivery=failed'])
})
