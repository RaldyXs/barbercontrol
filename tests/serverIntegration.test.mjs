import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SCRATCH_DATA_DIR =
  'C:\\Users\\jfper\\.gemini\\antigravity\\brain\\f1e14a4e-327b-4a22-af19-4fbe69a271e0\\scratch\\test-server-data';
const TEST_PORT = 3199;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

async function waitForServerReady() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${BASE_URL}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Server did not start in time');
}

test('server.js HTTP integration: health, UTF-8, stale payload immunity, valid payment & reset block', async () => {
  fs.mkdirSync(SCRATCH_DATA_DIR, { recursive: true });
  fs.copyFileSync('server-data/agenda-db.json', path.join(SCRATCH_DATA_DIR, 'agenda-db.json'));

  const child = spawn('node', ['server.js'], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATA_DIR: SCRATCH_DATA_DIR,
      SYNC_UPSTREAM: '',
      DATABASE_URL: '',
    },
    stdio: 'pipe',
  });

  try {
    const health = await waitForServerReady();
    assert.equal(health.ok, true);
    assert.equal(health.persistence, 'json-file');
    assert.equal(health.citas, 234);
    assert.equal(health.fiados, 17);

    // 1. Verificar UTF-8 limpio y datos reales
    const agendaResp = await fetch(`${BASE_URL}/api/agenda`);
    assert.ok(agendaResp.headers.get('content-type').includes('charset=utf-8'));
    const agenda = await agendaResp.json();
    const cabezon = agenda.fiados.find((f) => f.clienteNombre === 'Cabezón');
    assert.ok(cabezon, 'Debe conservar acentos UTF-8 en Cabezón');
    const chubiBefore = agenda.fiados.find((f) => f.id === 'fiado-1792302495405');
    const ezequielBefore = agenda.fiados.find((f) => f.id === 'fiado-1792680820012');

    // 2. Simular dispositivo obsoleto enviando Chubi viejo (sin movimientos), Antoni y Ezequiel sin pagar
    const stalePayload = {
      version: '1.0',
      fechaRespaldo: new Date().toISOString(),
      citas: agenda.citas,
      servicios: agenda.servicios,
      fiados: [
        {
          id: 'fiado-1792302495405',
          clienteNombre: 'Chubi',
          montoRD: 2400,
          concepto: 'Corte de cabello',
          fecha: '2026-10-18',
          saldado: false,
        },
        {
          id: 'fiado-1792788328811',
          clienteNombre: 'Antoni',
          montoRD: 5400,
          concepto: 'Corte de cabello',
          fecha: '2026-10-23',
          saldado: false,
        },
        {
          id: 'fiado-1792680820012',
          clienteNombre: 'Ezequiel',
          montoRD: 750,
          concepto: 'Corte de cabello',
          fecha: '2026-10-22',
          saldado: false,
        },
      ],
    };

    const postStale = await fetch(`${BASE_URL}/api/agenda`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stalePayload),
    });
    assert.equal(postStale.status, 200);

    const afterStale = await (await fetch(`${BASE_URL}/api/agenda`)).json();
    const chubiAfter = afterStale.fiados.find((f) => f.id === 'fiado-1792302495405');
    const antoniAfter = afterStale.fiados.find((f) => f.id === 'fiado-1792788328811');
    const ezequielAfter = afterStale.fiados.find((f) => f.id === 'fiado-1792680820012');
    assert.equal(chubiAfter.montoRD, chubiBefore.montoRD);
    assert.equal(chubiAfter.montoOriginalRD, chubiBefore.montoOriginalRD);
    assert.equal(chubiAfter.abonos.length, chubiBefore.abonos.length);
    assert.equal(chubiAfter.movimientos.length, chubiBefore.movimientos.length);
    assert.equal(antoniAfter.saldado, true);
    assert.equal(ezequielAfter.saldado, ezequielBefore.saldado);
    assert.equal(ezequielAfter.montoRD, ezequielBefore.montoRD);

    // 3. Registrar un abono válido a Enyer (-1000) y confirmar recálculo
    const enyer = afterStale.fiados.find((f) => f.clienteNombre === 'Enyer');
    const nowIso = new Date().toISOString();
    const enyerActualizado = {
      ...enyer,
      actualizadoEn: nowIso,
      movimientos: [
        ...enyer.movimientos,
        {
          id: 'abono-test-enyer',
          tipo: 'abono',
          montoRD: 1000,
          fecha: '2026-12-12',
          creadoEn: nowIso,
        },
      ],
    };

    const postAbono = await fetch(`${BASE_URL}/api/agenda`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        version: '1.0',
        fechaRespaldo: nowIso,
        citas: afterStale.citas,
        servicios: afterStale.servicios,
        fiados: [enyerActualizado],
      }),
    });
    assert.equal(postAbono.status, 200);

    const afterAbono = await (await fetch(`${BASE_URL}/api/agenda`)).json();
    const enyerFinal = afterAbono.fiados.find((f) => f.clienteNombre === 'Enyer');
    assert.equal(enyerFinal.montoRD, enyer.montoRD - 1000);
    assert.equal(enyerFinal.montoOriginalRD, enyer.montoOriginalRD);
    assert.equal(enyerFinal.abonos.length, enyer.abonos.length + 1);

    // 4. Bloquear reset:true accidental desde navegador
    const resetResp = await fetch(`${BASE_URL}/api/agenda`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    assert.equal(resetResp.status, 400);
  } finally {
    child.kill();
  }
});
