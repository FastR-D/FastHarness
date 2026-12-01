import {createInterface} from 'node:readline'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
const send=(value:unknown)=>process.stdout.write(JSON.stringify(value)+'\n')
const result=(id:unknown,value:unknown)=>send({jsonrpc:'2.0',id,result:value})
for await(const line of createInterface({input:process.stdin})){
 const request=JSON.parse(line)
 if(request.method==='initialize')result(request.id,{})
 if(request.method==='thread/start')result(request.id,{thread:{id:'fixture-thread'}})
 if(request.method==='turn/start'){
  // Exercise the race where native events arrive before turn/start resolves.
  send({method:'item/agentMessage/delta',params:{threadId:'other-owner',turnId:'fixture-turn',delta:'must not leak'}})
  if(request.params.input[0].text==='image'){
   if(!process.argv.includes('features.shell_tool=false'))throw new Error('Image execution did not disable shell')
   const path=join(process.cwd(),'generated.png')
   await writeFile(path,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1kAAAAASUVORK5CYII=','base64'))
   send({method:'item/started',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{id:'image',type:'imageGeneration'}}})
   send({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{id:'image',type:'imageGeneration',status:'completed',fileId:'attachment-id',savedPath:path,inputImages:[]}}})
  }else{
   send({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'comment',delta:'checking…'}})
   send({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{id:'comment',type:'agentMessage',phase:'commentary',text:'checking…'}}})
   send({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'message',delta:'hello'}})
   send({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{id:'message',type:'agentMessage',phase:'final_answer',text:'hello'}}})
  }
  result(request.id,{turn:{id:'fixture-turn'}})
  send({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed'}}})
 }
}
