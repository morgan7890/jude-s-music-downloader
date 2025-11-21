// server.js — CommonJS version (Node 16+). Requires yt-dlp and ffmpeg in PATH.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname)));

const OUT_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const jobs = {}; // in-memory job store for demo

function makeId(prefix='job') {
  return prefix + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
}

// /api/search?q=...
app.get('/api/search', (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ ok: true, items: [] });

  // If q looks like a YouTube ID or URL, try to extract ID
  const ytIdMatch = q.match(/(?:v=|\/)([A-Za-z0-9_-]{11})/);
  if (ytIdMatch) {
    const id = ytIdMatch[1];
    return res.json({ ok: true, items: [{ id, title: id, thumbnail: '' }] });
  }

  // Use yt-dlp search fallback: ytsearch8:
  const args = ['--flat-playlist', '--print', '%(id)s\\t%(title)s', 'ytsearch8:' + q];
  const p = spawn('yt-dlp', args);

  let out = '', err = '';
  p.stdout.on('data', d => out += d.toString());
  p.stderr.on('data', d => err += d.toString());
  p.on('close', code => {
    if (code !== 0) {
      console.error('yt-dlp failed:', err);
      return res.status(500).json({ ok: false, error: 'yt-dlp failed', detail: err });
    }
    const lines = out.split(/\r?\n/).filter(Boolean);
    const items = lines.map(l => {
      const [id, title] = l.split('\t');
      return { id, title, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
    });
    res.json({ ok: true, items });
  });
});

// POST /api/convert { id, format }
app.post('/api/convert', (req, res) => {
  const { id, format } = req.body;
  if (!id || !format) return res.status(400).json({ ok: false, error: 'missing id or format' });
  if (!['mp3','mp4'].includes(format)) return res.status(400).json({ ok:false, error:'invalid format' });

  const jobId = makeId('job');
  const outpath = path.join(OUT_DIR, `${jobId}.${format}`);
  jobs[jobId] = { id: jobId, status: 'queued', outpath, format, sourceId: id, created: Date.now() };

  // process job asynchronously
  (async () => {
    jobs[jobId].status = 'processing';
    try {
      const url = 'https://www.youtube.com/watch?v=' + id;

      if (format === 'mp3') {
        // download and extract audio to mp3
        const tmpTemplate = path.join(OUT_DIR, `${jobId}.%(ext)s`);
        const args = ['--extract-audio','--audio-format','mp3','-o', tmpTemplate, url];
        await runCommand('yt-dlp', args);
        // find resulting mp3
        const found = fs.readdirSync(OUT_DIR).find(f => f.startsWith(jobId) && f.endsWith('.mp3'));
        if (!found) throw new Error('mp3 not found after yt-dlp');
        fs.renameSync(path.join(OUT_DIR, found), outpath);
      } else {
        // mp4: bestvideo+audio or fallback
        const tmpTemplate = path.join(OUT_DIR, `${jobId}.%(ext)s`);
        const args = ['-f','bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best','-o', tmpTemplate, url];
        await runCommand('yt-dlp', args);
        const found = fs.readdirSync(OUT_DIR).find(f => f.startsWith(jobId) && (f.endsWith('.mp4')||f.endsWith('.mkv')||f.endsWith('.webm')));
        if (!found) throw new Error('video not found after yt-dlp');
        const src = path.join(OUT_DIR, found);
        if (!src.endsWith('.mp4')) {
          // transcode to mp4
          await runCommand('ffmpeg', ['-y','-i', src,'-c:v','libx264','-c:a','aac', outpath]);
          fs.unlinkSync(src);
        } else {
          fs.renameSync(src, outpath);
        }
      }

      jobs[jobId].status = 'done';
      jobs[jobId].finished = Date.now();
    } catch (e) {
      console.error('job error', e);
      jobs[jobId].status = 'error';
      jobs[jobId].error = String(e);
    }
  })();

  res.json({ ok: true, jobId });
});

// GET /api/job/:jobId
app.get('/api/job/:jobId', (req, res) => {
  const j = jobs[req.params.jobId];
  if (!j) return res.status(404).json({ ok: false, error: 'job not found' });
  res.json({ ok: true, job: { id: j.id, status: j.status, format: j.format, created: j.created, finished: j.finished, error: j.error } });
});

// GET /api/download?id=<jobId>
app.get('/api/download', (req, res) => {
  const id = req.query.id;
  if (!id) return res.status(400).send('missing id');
  const j = jobs[id];
  if (!j) return res.status(404).send('job not found');
  if (j.status !== 'done') return res.status(409).send('job not ready: ' + j.status);
  res.download(j.outpath);
});

// health
app.get('/.well-known/health', (req,res) => res.json({ ok:true, ts: Date.now() }));

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore','pipe','pipe'] });
    let stderr = '';
    p.stderr.on('data', d => stderr += d.toString());
    p.stdout.on('data', () => {}); // ignore stdout
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`${cmd} exit ${code}: ${stderr}`)));
  });
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Server listening on', PORT));
