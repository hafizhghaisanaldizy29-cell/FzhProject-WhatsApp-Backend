import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8787);
const KEY = process.env.STUDIO_CLOUD_AGENT_KEY || '';
const UNIT = process.env.STUDIO_DESKTOP_UNIT || 'kasmvnc';
if (KEY.length < 32) throw new Error('STUDIO_CLOUD_AGENT_KEY wajib minimal 32 karakter.');
const send = (res, code, data) => { res.writeHead(code, {'content-type':'application/json','cache-control':'no-store'}); res.end(JSON.stringify(data)); };
const server = http.createServer(async (req,res) => {
  if (!['GET','POST'].includes(req.method)) return send(res,405,{ok:false,error:'Method tidak didukung.'});
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(res,401,{ok:false,error:'Unauthorized'});
  try {
    if (req.url === '/health' && req.method === 'GET') {
      let running = false;
      try { const {stdout} = await execFileAsync('systemctl',['is-active',UNIT]); running = stdout.trim() === 'active'; } catch {}
      return send(res,200,{ok:true,service:'Fzh Studio Cloud Agent',running,unit:UNIT});
    }
    if (req.url === '/start' && req.method === 'POST') {
      await execFileAsync('systemctl',['start',UNIT]);
      return send(res,200,{ok:true,running:true,message:'Desktop service dimulai.'});
    }
    if (req.url === '/stop' && req.method === 'POST') {
      await execFileAsync('systemctl',['stop',UNIT]);
      return send(res,200,{ok:true,running:false,message:'Desktop service dihentikan.'});
    }
    return send(res,404,{ok:false,error:'Not found'});
  } catch (e) { return send(res,500,{ok:false,error:e.message || 'Perintah gagal.'}); }
});
server.listen(PORT,'127.0.0.1',()=>console.log(`Fzh Studio Cloud Agent listening on 127.0.0.1:${PORT}`));
