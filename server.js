// Company daily log and notification system. Run with: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const UPLOAD_DIR = path.join(ROOT, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1', user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '', database: process.env.DB_NAME || 'logs',
  charset: 'utf8mb4', dateStrings: true, connectionLimit: 10
});
const sessions = new Map();
const clients = new Set();

async function setup() {
  await db.query(`CREATE TABLE IF NOT EXISTS users (
    user_id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50) NOT NULL UNIQUE,
    email VARCHAR(254) NOT NULL DEFAULT '', password_hash VARCHAR(200) NOT NULL, role VARCHAR(10) NOT NULL DEFAULT 'user',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) DEFAULT CHARSET=utf8mb4`);
  const [userColumns] = await db.query('SHOW COLUMNS FROM users');
  if (!userColumns.some(column => column.Field === 'email')) await db.query("ALTER TABLE users ADD COLUMN email VARCHAR(254) NOT NULL DEFAULT '' AFTER username");
  await db.query(`CREATE TABLE IF NOT EXISTS notifications (
    notification_id INT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(150) NOT NULL,
    description TEXT NOT NULL, type VARCHAR(50) NOT NULL DEFAULT 'General',
    poested_by VARCHAR(50), status VARCHAR(30) NOT NULL DEFAULT 'Published',
    expiry_date DATETIME NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS activity_logs (
    log_id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50) NOT NULL,
    action VARCHAR(50) NOT NULL, details VARCHAR(255), created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS notification_reads (
    notification_id INT NOT NULL, user_id INT NOT NULL, read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (notification_id, user_id)
  ) DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS attendance (
    attendance_id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
    work_date DATE NOT NULL, check_in DATETIME NULL, check_out DATETIME NULL,
    UNIQUE KEY one_record_per_day (user_id, work_date)
  ) DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS daily_logs (
    log_id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, title VARCHAR(150) NOT NULL,
    body TEXT NOT NULL, work_date DATE NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX (work_date), INDEX (user_id)
  ) DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS attachments (
    attachment_id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL,
    log_id INT NULL, notification_id INT NULL, original_name VARCHAR(255) NOT NULL,
    stored_name VARCHAR(100) NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX (log_id), INDEX (notification_id)
  ) DEFAULT CHARSET=utf8mb4`);
  const [[admin]] = await db.query("SELECT user_id FROM users WHERE role = 'admin' LIMIT 1");
  if (!admin) {
    const password = crypto.randomBytes(5).toString('hex');
    await db.execute("INSERT INTO users (username,password_hash,role) VALUES ('admin',?,'admin')", [hashPassword(password)]);
    console.log('\n*** ADMIN ACCOUNT CREATED (shown once) ***\nUsername: admin\nPassword: ' + password + '\n');
  }
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(password, salt, 64).toString('hex');
}
function checkPassword(password, stored) {
  const salt = stored.split(':')[0], a = Buffer.from(hashPassword(password, salt)), b = Buffer.from(stored);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function token(req) { return /(?:^|;\s*)session=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1]; }
function json(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}
function page(res, file, type = 'text/html') {
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(ROOT, file)).pipe(res);
}
function redirect(res, location) { res.writeHead(302, { Location: location }); res.end(); }
async function body(req, limit = 8 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw Object.assign(new Error('Upload is too large (maximum 6 MB).'), { status: 413 }); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}
async function logAction(username, action, details = null) {
  await db.execute('INSERT INTO activity_logs (username,action,details) VALUES (?,?,?)', [username.slice(0,50), action, details?.slice(0,255) || null]);
}
function today() { return new Date().toISOString().slice(0,10); }
async function savePdf(file, userId) {
  if (!file) return null;
  const name = String(file.name || 'document.pdf').replace(/[\\/\0-\x1f]/g, '_').slice(-255);
  if (!name.toLowerCase().endsWith('.pdf')) throw Object.assign(new Error('Please attach a PDF file.'), { status: 400 });
  const bytes = Buffer.from(String(file.data || ''), 'base64');
  if (!bytes.length || bytes.length > 5 * 1024 * 1024 || bytes.subarray(0,5).toString() !== '%PDF-') throw Object.assign(new Error('PDF must be valid and no larger than 5 MB.'), { status: 400 });
  const stored = crypto.randomBytes(16).toString('hex') + '.pdf';
  await fs.promises.writeFile(path.join(UPLOAD_DIR, stored), bytes, { flag: 'wx' });
  return { name, stored, userId };
}
async function addAttachment(file, userId, field, id) {
  const saved = await savePdf(file, userId); if (!saved) return;
  await db.execute(`INSERT INTO attachments (user_id,${field},original_name,stored_name) VALUES (?,?,?,?)`, [userId,id,saved.name,saved.stored]);
}
async function dashboard(user) {
  const [[clock]] = await db.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today");
  const [notices] = await db.execute(`SELECT n.notification_id,n.title,n.description,n.type,n.poested_by AS posted_by,n.created_at,n.expiry_date,r.read_at
    FROM notifications n LEFT JOIN notification_reads r ON r.notification_id=n.notification_id AND r.user_id=?
    WHERE n.status='Published' AND (n.expiry_date IS NULL OR n.expiry_date>NOW()) ORDER BY n.created_at DESC LIMIT 40`, [user.user_id]);
  const [attendanceRows] = await db.execute('SELECT * FROM attendance WHERE user_id=? AND work_date=?', [user.user_id,today()]);
  const [myLogs] = await db.execute(`SELECT l.*, (SELECT COUNT(*) FROM attachments a WHERE a.log_id=l.log_id) AS attachment_count
    FROM daily_logs l WHERE l.user_id=? ORDER BY l.work_date DESC,l.log_id DESC LIMIT 20`, [user.user_id]);
  const [files] = await db.execute(`SELECT attachment_id,log_id,notification_id,original_name FROM attachments
    WHERE user_id=? OR notification_id IN (SELECT notification_id FROM notifications WHERE status='Published' AND (expiry_date IS NULL OR expiry_date>NOW()))
    ORDER BY attachment_id DESC LIMIT 40`, [user.user_id]);
  return { me: user.username, role:user.role, today:clock.today, notifications:notices, attendance:attendanceRows[0] || null, logs:myLogs, files };
}
async function adminDashboard(user) {
  const [[clock]] = await db.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today");
  const [users] = await db.query(`SELECT u.user_id,u.username,u.email,u.role,u.created_at,a.check_in,a.check_out,a.work_date
    FROM users u LEFT JOIN attendance a ON a.user_id=u.user_id AND a.work_date=CURDATE() ORDER BY u.role,u.username`);
  const [logs] = await db.query(`SELECT l.*,u.username,(SELECT COUNT(*) FROM attachments a WHERE a.log_id=l.log_id) AS attachment_count
    FROM daily_logs l JOIN users u ON u.user_id=l.user_id ORDER BY l.work_date DESC,l.log_id DESC LIMIT 100`);
  const [files] = await db.query('SELECT attachment_id,log_id,notification_id,original_name FROM attachments ORDER BY attachment_id DESC LIMIT 150');
  const [notices] = await db.query(`SELECT n.notification_id,n.title,n.description,n.type,n.poested_by AS posted_by,n.created_at,n.expiry_date,
    (SELECT GROUP_CONCAT(u.username SEPARATOR ', ') FROM notification_reads r JOIN users u ON u.user_id=r.user_id WHERE r.notification_id=n.notification_id) AS read_by
    FROM notifications n ORDER BY n.notification_id DESC LIMIT 40`);
  const [activity] = await db.query('SELECT * FROM activity_logs ORDER BY log_id DESC LIMIT 60');
  const onlineIds = new Set([...clients].map(c => c.user.user_id));
  for (const u of users) u.online = onlineIds.has(u.user_id);
  return { me:user.username, today:clock.today, users, logs, notifications:notices, activity, files };
}
async function postsPage(user, kind, offset) {
  const limit=30, safeOffset=Math.max(0,Math.min(1000000,offset));
  if(kind==='reports') {
    const sql=user.role==='admin'
      ? `SELECT l.*,u.username,(SELECT COUNT(*) FROM attachments a WHERE a.log_id=l.log_id) AS attachment_count FROM daily_logs l JOIN users u ON u.user_id=l.user_id ORDER BY l.work_date DESC,l.log_id DESC LIMIT ? OFFSET ?`
      : `SELECT l.*,u.username,(SELECT COUNT(*) FROM attachments a WHERE a.log_id=l.log_id) AS attachment_count FROM daily_logs l JOIN users u ON u.user_id=l.user_id WHERE l.user_id=? ORDER BY l.work_date DESC,l.log_id DESC LIMIT ? OFFSET ?`;
    const params=user.role==='admin'?[limit,safeOffset]:[user.user_id,limit,safeOffset];
    const [rows]=await db.execute(sql,params);
    const ids=rows.map(row=>row.log_id),files=ids.length?(await db.query(`SELECT attachment_id,log_id,original_name FROM attachments WHERE log_id IN (${ids.map(()=>'?').join(',')})`,ids))[0]:[];
    return {kind,rows,files,hasMore:rows.length===limit,offset:safeOffset};
  }
  if(kind==='announcements') {
    const sql=user.role==='admin'
      ? `SELECT n.notification_id,n.title,n.description,n.type,n.poested_by AS posted_by,n.created_at,n.expiry_date,NULL AS read_at,(SELECT GROUP_CONCAT(u.username SEPARATOR ', ') FROM notification_reads r JOIN users u ON u.user_id=r.user_id WHERE r.notification_id=n.notification_id) AS read_by FROM notifications n ORDER BY n.created_at DESC,n.notification_id DESC LIMIT ? OFFSET ?`
      : `SELECT n.notification_id,n.title,n.description,n.type,n.poested_by AS posted_by,n.created_at,n.expiry_date,r.read_at,NULL AS read_by FROM notifications n LEFT JOIN notification_reads r ON r.notification_id=n.notification_id AND r.user_id=? WHERE n.status='Published' AND (n.expiry_date IS NULL OR n.expiry_date>NOW()) ORDER BY n.created_at DESC,n.notification_id DESC LIMIT ? OFFSET ?`;
    const params=user.role==='admin'?[limit,safeOffset]:[user.user_id,limit,safeOffset];
    const [rows]=await db.execute(sql,params);
    const ids=rows.map(row=>row.notification_id),files=ids.length?(await db.query(`SELECT attachment_id,notification_id,original_name FROM attachments WHERE notification_id IN (${ids.map(()=>'?').join(',')})`,ids))[0]:[];
    return {kind,rows,files,hasMore:rows.length===limit,offset:safeOffset};
  }
  return null;
}
async function push(client) {
  try {
    const data = client.user.role === 'admin' ? await adminDashboard(client.user) : await dashboard(client.user);
    const snapshot = JSON.stringify(data); if (snapshot !== client.last) { client.last=snapshot; client.res.write(`data: ${snapshot}\n\n`); }
  } catch (e) { console.error('Live update:', e.message); }
}
function pushAll() { for (const client of clients) push(client); }

async function handle(req,res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`), route = `${req.method} ${url.pathname}`;
  const currentToken = token(req), user = sessions.get(currentToken), home = user ? (user.role==='admin'?'/admin':'/user') : '/';
  if (route==='GET /') return user ? redirect(res,home) : page(res,'login.html');
  if (route==='GET /style.css') return page(res,'style.css','text/css');
  if (route==='GET /app.js') return page(res,'app.js','application/javascript');
  if (route==='GET /service-worker.js') return page(res,'service-worker.js','application/javascript');
  if (route==='GET /manifest.webmanifest') return page(res,'manifest.webmanifest','application/manifest+json');
  if (route==='GET /icon.svg') return page(res,'icon.svg','image/svg+xml');
  if (route==='GET /admin') return user?.role==='admin' ? page(res,'admin.html') : redirect(res,home);
  if (route==='GET /user') return user?.role==='user' ? page(res,'user.html') : redirect(res,home);
  if (route==='GET /reports' || route==='GET /announcements') return user ? page(res,'posts.html') : redirect(res,'/');
  if (route==='POST /login') {
    const data=await body(req), name=String(data.username||'').trim(); const [rows]=await db.execute('SELECT * FROM users WHERE username=?',[name]); const found=rows[0];
    if(!found || !checkPassword(String(data.password||''),found.password_hash)){ if(name) await logAction(name,'Failed login'); return json(res,401,{error:'Username or password is incorrect.'}); }
    const id=crypto.randomBytes(32).toString('hex'); const session={user_id:found.user_id,username:found.username,role:found.role}; sessions.set(id,session); await logAction(name,'Signed in'); pushAll();
    return json(res,200,{go:found.role==='admin'?'/admin':'/user'},{'Set-Cookie':`session=${id}; HttpOnly; SameSite=Strict; Path=/`});
  }
  if(route==='POST /register'){
    const data=await body(req), username=String(data.username||'').trim(), email=String(data.email||'').trim().toLowerCase(), password=String(data.password||'');
    if(!/^[A-Za-z0-9_]{3,50}$/.test(username)) return json(res,400,{error:'Use 3–50 letters, numbers, or underscores for your username.'});
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254) return json(res,400,{error:'Enter a valid email address.'});
    if(password.length<8) return json(res,400,{error:'Use a password with at least 8 characters.'});
    try { await db.execute('INSERT INTO users (username,email,password_hash) VALUES (?,?,?)',[username,email,hashPassword(password)]); }
    catch(e){ if(e.code==='ER_DUP_ENTRY') return json(res,400,{error:'That username is already in use.'}); throw e; }
    await logAction(username,'Account created'); pushAll(); return json(res,201,{message:'Account created. You can now sign in.'});
  }
  if(!user) return json(res,401,{error:'Your session ended. Please sign in again.'});
  if(route==='GET /events'){
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});
    const client={res,user,token:currentToken,last:''}; clients.add(client); req.on('close',()=>{clients.delete(client);pushAll();}); push(client); return;
  }
  if(route==='POST /logout') { sessions.delete(currentToken); for(const c of clients) if(c.token===currentToken){clients.delete(c);c.res.end();} await logAction(user.username,'Signed out'); return json(res,200,{go:'/'},{'Set-Cookie':'session=; Max-Age=0; Path=/'}); }
  if(route==='GET /api/dashboard') return json(res,200,user.role==='admin'?await adminDashboard(user):await dashboard(user));
  if(route==='GET /api/posts') { const result=await postsPage(user,url.searchParams.get('kind'),Number(url.searchParams.get('offset'))||0);return result?json(res,200,result):json(res,400,{error:'Choose reports or announcements.'}); }
  if(route==='POST /api/notifications' && user.role==='admin') {
    const d=await body(req),title=String(d.title||'').trim(),description=String(d.description||'').trim(),type=String(d.type||'General').trim();
    if(!title||!description) return json(res,400,{error:'Add a title and message first.'});
    if(title.length>150||type.length>50) return json(res,400,{error:'Some text is too long.'});
    const expiry=d.expiry_date?String(d.expiry_date).replace('T',' '):null;
    const [result]=await db.execute('INSERT INTO notifications (title,description,type,poested_by,expiry_date) VALUES (?,?,?,?,?)',[title,description,type,user.username,expiry]);
    try { await addAttachment(d.file,user.user_id,'notification_id',result.insertId); } catch(e){ await db.execute('DELETE FROM notifications WHERE notification_id=?',[result.insertId]); throw e; }
    await logAction(user.username,'Posted notice',title); pushAll(); return json(res,201,{message:'Notice published.'});
  }
  if(route==='POST /api/read' && user.role==='user') { const d=await body(req),id=Number(d.notification_id); await db.execute('INSERT IGNORE INTO notification_reads (notification_id,user_id) VALUES (?,?)',[id,user.user_id]); pushAll(); return json(res,200,{}); }
  if(route==='POST /api/attendance' && user.role==='user') {
    const d=await body(req),[[clock]]=await db.query("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today"),day=clock.today,valid=String(d.code||'').trim()===`WORK-${day.replaceAll('-','')}`;
    if(!valid) return json(res,400,{error:'That QR code is not for today. Ask your admin for the current code.'});
    const [rows]=await db.execute('SELECT * FROM attendance WHERE user_id=? AND work_date=?',[user.user_id,day]);
    if(!rows.length){await db.execute('INSERT INTO attendance (user_id,work_date,check_in) VALUES (?,?,NOW())',[user.user_id,day]);await logAction(user.username,'Checked in');}
    else if(!rows[0].check_out){await db.execute('UPDATE attendance SET check_out=NOW() WHERE attendance_id=?',[rows[0].attendance_id]);await logAction(user.username,'Checked out');}
    else return json(res,400,{error:'You have already checked in and out today.'});
    pushAll(); return json(res,200,{message:rows.length?'Checked out. Have a good day!':'Checked in. Have a good day!'});
  }
  if(route==='POST /api/logs' && user.role==='user') {
    const d=await body(req),title=String(d.title||'').trim(),text=String(d.body||'').trim(),day=String(d.work_date||today());
    if(!title||!text) return json(res,400,{error:'Add a title and a short summary of your work.'});
    if(title.length>150||text.length>10000||!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json(res,400,{error:'Please check the report date and text length.'});
    const [result]=await db.execute('INSERT INTO daily_logs (user_id,title,body,work_date) VALUES (?,?,?,?)',[user.user_id,title,text,day]);
    try { await addAttachment(d.file,user.user_id,'log_id',result.insertId); } catch(e){ await db.execute('DELETE FROM daily_logs WHERE log_id=?',[result.insertId]); throw e; }
    await logAction(user.username,'Submitted daily log',title); pushAll(); return json(res,201,{message:'Daily log submitted.'});
  }
  if(route==='POST /api/users/role' && user.role==='admin') {
    const d=await body(req),id=Number(d.user_id),role=d.role==='admin'?'admin':'user';
    if(id===user.user_id&&role!=='admin') return json(res,400,{error:'You cannot remove your own admin access.'});
    await db.execute('UPDATE users SET role=? WHERE user_id=?',[role,id]); await logAction(user.username,'Changed user role',`${id} → ${role}`); pushAll(); return json(res,200,{message:'Role updated.'});
  }
  if(route==='GET /api/files') {
    const id=Number(url.searchParams.get('id')), [rows]=await db.execute(`SELECT a.* FROM attachments a WHERE a.attachment_id=? AND (a.user_id=? OR ?='admin' OR (a.notification_id IS NOT NULL AND EXISTS(SELECT 1 FROM notifications n WHERE n.notification_id=a.notification_id AND n.status='Published' AND (n.expiry_date IS NULL OR n.expiry_date>NOW()))))`,[id,user.user_id,user.role]);
    if(!rows.length) return json(res,404,{error:'File not found.'});
    const file=rows[0],full=path.join(UPLOAD_DIR,path.basename(file.stored_name)); if(!fs.existsSync(full)) return json(res,404,{error:'File is unavailable.'});
    res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':`inline; filename="${file.original_name.replace(/["\r\n]/g,'_')}"`,'X-Content-Type-Options':'nosniff'}); return fs.createReadStream(full).pipe(res);
  }
  return json(res,404,{error:'Page or action not found.'});
}
const server=http.createServer((req,res)=>handle(req,res).catch(e=>{console.error('Request error:',e.message);if(!res.headersSent)json(res,e.status||500,{error:e.status?e.message:'The server could not complete that action. Check the database connection.'});}));
setInterval(pushAll,2500);
setup().then(()=>server.listen(PORT,HOST,()=>console.log(`Company Logbook is ready at http://localhost:${PORT}`))).catch(e=>{console.error('Cannot start:',e.message);process.exit(1);});
