// Servidor de producción para BarberControl RD
// Soporta PostgreSQL persistente (DATABASE_URL: Neon, Supabase, Render Postgres) y respaldo JSON atómico local.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { mergeAgendaPayloads, normalizarFiado } from './shared/agendaMerge.js';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const DIST_DIR = path.join(__dirname, 'dist');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'server-data');
const DB_FILE = path.join(DATA_DIR, 'agenda-db.json');
const DATABASE_URL = process.env.DATABASE_URL ? process.env.DATABASE_URL.trim() : '';

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

let inMemoryAgenda = null;
let pool = null;
let snapshotCounter = 0;

function leerArchivoJSONLocal() {
  if (!fs.existsSync(DB_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (parsed && !parsed.empty && Array.isArray(parsed.fiados)) {
      parsed.fiados = parsed.fiados.map((f) => normalizarFiado(f));
    }
    return parsed;
  } catch (err) {
    console.error('Error cargando base de datos local:', err);
    return null;
  }
}

function guardarArchivoAtomico(data) {
  const json = JSON.stringify(data, null, 2);
  const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, json, 'utf-8');
  fs.renameSync(tmpFile, DB_FILE);
}

async function initPersistence() {
  const archivoLocal = leerArchivoJSONLocal();

  if (!DATABASE_URL) {
    inMemoryAgenda = archivoLocal;
    console.log('ℹ️ DATABASE_URL no configurada. Usando almacenamiento JSON local:', DB_FILE);
    return;
  }

  try {
    const isLocalHost =
      DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: isLocalHost ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS agenda_state (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS agenda_snapshots (
        id SERIAL PRIMARY KEY,
        payload JSONB NOT NULL,
        reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const res = await pool.query(`SELECT payload FROM agenda_state WHERE id = 'main'`);
    if (res.rows.length > 0 && res.rows[0].payload && !res.rows[0].payload.empty) {
      const dbData = res.rows[0].payload;
      if (Array.isArray(dbData.fiados)) {
        dbData.fiados = dbData.fiados.map((f) => normalizarFiado(f));
      }
      inMemoryAgenda = dbData;
      console.log(
        `✅ PostgreSQL conectado: ${dbData.citas?.length || 0} citas, ${dbData.fiados?.length || 0} fiados cargados.`
      );
    } else if (archivoLocal && !archivoLocal.empty) {
      // Sembrar PostgreSQL automáticamente en la primera conexión sin perder los datos existentes
      await pool.query(
        `INSERT INTO agenda_state (id, payload, updated_at)
         VALUES ('main', $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [JSON.stringify(archivoLocal)]
      );
      await pool.query(
        `INSERT INTO agenda_snapshots (payload, reason) VALUES ($1::jsonb, $2)`,
        [JSON.stringify(archivoLocal), 'initial-seed']
      );
      inMemoryAgenda = archivoLocal;
      console.log(
        `✅ PostgreSQL sembrado desde archivo inicial: ${archivoLocal.citas?.length || 0} citas, ${archivoLocal.fiados?.length || 0} fiados.`
      );
    } else {
      console.log('✅ PostgreSQL conectado (base de datos inicialmente vacía).');
    }
  } catch (err) {
    console.error('❌ Error conectando PostgreSQL, manteniendo respaldo local:', err);
    pool = null;
    inMemoryAgenda = archivoLocal;
  }
}

const initReady = initPersistence();

// Cola secuencial de escritura para evitar condiciones de carrera entre POST simultáneos
let writeQueue = Promise.resolve();

function encolarEscritura(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

async function obtenerEstadoActual() {
  if (pool) {
    try {
      const res = await pool.query(`SELECT payload FROM agenda_state WHERE id = 'main'`);
      if (res.rows.length > 0 && res.rows[0].payload && !res.rows[0].payload.empty) {
        inMemoryAgenda = res.rows[0].payload;
        return inMemoryAgenda;
      }
    } catch (err) {
      console.error('Error leyendo desde PostgreSQL:', err);
    }
  }
  return inMemoryAgenda || leerArchivoJSONLocal();
}

async function persistirEstadoSeguro(finalData) {
  if (pool) {
    await pool.query(
      `INSERT INTO agenda_state (id, payload, updated_at)
       VALUES ('main', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      [JSON.stringify(finalData)]
    );

    snapshotCounter += 1;
    // Guardar snapshot histórico cada 10 escrituras y conservar los últimos 30
    if (snapshotCounter % 10 === 1) {
      pool
        .query(`INSERT INTO agenda_snapshots (payload, reason) VALUES ($1::jsonb, $2)`, [
          JSON.stringify(finalData),
          'auto-checkpoint',
        ])
        .then(() =>
          pool.query(`
            DELETE FROM agenda_snapshots
            WHERE id NOT IN (
              SELECT id FROM agenda_snapshots ORDER BY id DESC LIMIT 30
            )
          `)
        )
        .catch((err) => console.warn('Aviso guardando snapshot histórico:', err.message));
    }
  }

  try {
    guardarArchivoAtomico(finalData);
  } catch (writeErr) {
    console.error('Error guardando respaldo atómico en disco:', writeErr);
    if (!pool) throw writeErr;
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlPath = req.url.split('?')[0];

  if (urlPath === '/api/health') {
    await initReady;
    const estado = inMemoryAgenda;
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        persistence: pool ? 'postgres' : 'json-file',
        citas: Array.isArray(estado?.citas) ? estado.citas.length : 0,
        fiados: Array.isArray(estado?.fiados) ? estado.fiados.length : 0,
        fechaRespaldo: estado?.fechaRespaldo || null,
      })
    );
    return;
  }

  if (urlPath === '/api/agenda') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    if (req.method === 'GET') {
      await initReady;
      const actual = await obtenerEstadoActual();
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (actual && !actual.empty) {
        res.writeHead(200);
        res.end(JSON.stringify(actual));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ empty: true }));
      return;
    }

    if (req.method === 'POST') {
      await initReady;
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        encolarEscritura(async () => {
          try {
            const incoming = JSON.parse(body);
            if (!incoming || typeof incoming !== 'object' || incoming.reset === true) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ error: 'Payload inválido o acción no permitida' }));
              return;
            }

            const existing = await obtenerEstadoActual();
            const finalData =
              existing && !existing.empty
                ? mergeAgendaPayloads(existing, incoming, { prefer: 'incoming' })
                : mergeAgendaPayloads(null, incoming, { prefer: 'incoming' });

            await persistirEstadoSeguro(finalData);
            inMemoryAgenda = finalData;

            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, timestamp: finalData.fechaRespaldo }));
          } catch (err) {
            console.error('Error procesando POST /api/agenda:', err);
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Error interno al guardar datos' }));
          }
        });
      });
      return;
    }
  }

  // SERVICIO DE ARCHIVOS ESTÁTICOS (PWA)
  let filePath = path.join(DIST_DIR, urlPath === '/' ? 'index.html' : urlPath);

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Error interno del servidor');
        return;
      }

      if (ext === '.html') {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }

      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });
});

server.listen(PORT, '0.0.0.0', async () => {
  await initReady;
  console.log('========================================================');
  console.log(`💈 BarberControl RD corriendo en puerto ${PORT}`);
  console.log(`👉 Modo de persistencia: ${pool ? 'PostgreSQL (DATABASE_URL)' : `Archivo local (${DB_FILE})`}`);
  console.log('========================================================');

  const upstream = process.env.SYNC_UPSTREAM || process.env.RENDER_URL;
  if (upstream) {
    import('./scripts/sync-daemon.js').catch((err) => {
      console.warn('[Sync] No se pudo iniciar el demonio de sincronización integrado:', err.message);
    });
  }
});
