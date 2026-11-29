// Only the private Unix socket is reachable. No DNS, host networking or Docker socket.
import http from 'node:http'
import {spawn} from 'node:child_process'
const server=http.createServer((incoming,outgoing)=>{
 const upstream=http.request({socketPath:'/gateway/provider.sock',method:incoming.method,path:incoming.url,headers:{'content-type':'application/json',...(incoming.headers['anthropic-beta']?{'anthropic-beta':incoming.headers['anthropic-beta']}:{})}},response=>{
  outgoing.writeHead(response.statusCode??502,{'content-type':response.headers['content-type']??'application/json'});response.pipe(outgoing)
 });
 upstream.on('error',()=>{outgoing.writeHead(502);outgoing.end()});outgoing.on('close',()=>upstream.destroy());incoming.pipe(upstream)
})
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(4387,'127.0.0.1',resolve)})
const [command,...args]=process.argv.slice(2)
if(!['codex','claude'].includes(command))throw new Error('Unknown provider')
const child=spawn(command,args,{stdio:'inherit',env:process.env})
child.on('error',()=>process.exit(1))
child.on('exit',code=>{server.close();process.exit(code??1)})
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal))
