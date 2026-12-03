import { execSync } from 'node:child_process';
import net from 'node:net';
import app from './app.js';
import { config } from './config/index.js';
import prisma from './database/prisma.js';
import { activeExecutionsMap } from './services/isolatedExecutionWorker.js';
import { startExecutionReaper } from './services/executionQueueService.js';

const freePortIfOccupied = (port) => {
  try {
    if (process.platform === 'linux') {
      try {
        execSync(`fuser -k ${port}/tcp 2>/dev/null || true`);
      } catch (_) {
        try {
          execSync(`lsof -ti:${port} | xargs -r kill -9 2>/dev/null || true`);
        } catch (_) {}
      }
    } else if (process.platform === 'win32') {
      try {
        const output = execSync(`netstat -ano | findstr :${port}`).toString();
        const lines = output.trim().split('\n');
        for (const line of lines) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && pid !== `${process.pid}` && pid !== '0') {
            execSync(`taskkill /F /PID ${pid} 2>nul || exit 0`);
          }
        }
      } catch (_) {}
    }
  } catch (_) {}
};

const bindServerWithRetry = (port, retries = 2) => {
  return new Promise((resolve, reject) => {
    const attempt = (remaining) => {
      const s = app.listen(port, () => {
        resolve(s);
      });

      s.once('error', async (err) => {
        if (err.code === 'EADDRINUSE' && remaining > 0) {
          console.warn(`[PORT RECOVERY] Port ${port} is occupied by a stale process. Automatically releasing port and retrying...`);
          freePortIfOccupied(port);
          await new Promise((r) => setTimeout(r, 1500));
          attempt(remaining - 1);
        } else {
          reject(err);
        }
      });
    };

    attempt(retries);
  });
};

const startServer = async () => {
  try {
    // Verify database connection
    await prisma.$connect();
    console.log('✓ Successfully connected to PostgreSQL database (coderharbor_db)');

    // Ensure core skill tracks exist (including Gen AI and PL/SQL)
    const coreSkills = [
      { name: 'Python', slug: 'python', description: 'Python programming & problem solving' },
      { name: 'Java', slug: 'java', description: 'Java object-oriented application development' },
      { name: 'SQL', slug: 'sql', description: 'Relational database queries & data management' },
      { name: 'PL/SQL', slug: 'plsql', description: 'Procedural SQL, stored procedures, cursors, triggers, and packages' },
      { name: 'Data Analysis', slug: 'data-analysis', description: 'Data analytics, reporting, and metrics' },
      { name: 'Software Testing', slug: 'software-testing', description: 'Quality assurance, test cases, and validation' },
      { name: 'Gen AI', slug: 'gen-ai', description: 'Generative AI, LLMs, prompt engineering, RAG, and AI agents' },
    ];
    for (const s of coreSkills) {
      await prisma.skill.upsert({
        where: { slug: s.slug },
        update: {},
        create: { name: s.name, slug: s.slug, description: s.description },
      }).catch(() => {});
    }

    const server = await bindServerWithRetry(config.port, 2);
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    startExecutionReaper();

    // WebSocket upgrade proxy for active preview servers (e.g. Streamlit /_stcore/stream, Gradio)
    server.on('upgrade', (req, socket, head) => {
      try {
        const match = (req.url || '').match(/^\/(?:previews|api\/proxy|api\/preview)\/([a-zA-Z0-9_-]+)/);
        if (!match || !match[1]) {
          socket.destroy();
          return;
        }
        const rawId = match[1];
        const cleanId = rawId.replace(/^managed-/, '');
        const active = activeExecutionsMap.get(cleanId) || activeExecutionsMap.get(rawId);
        if (!active || !active.port) {
          socket.destroy();
          return;
        }

        const routePrefixRegex = new RegExp(`^/(?:previews|api/proxy|api/preview)/${rawId}`);
        const targetPath = active.preservePrefix ? req.url : req.url.replace(routePrefixRegex, '') || '/';

        const upstream = net.connect(active.port, '127.0.0.1', () => {
          const headerLines = [`${req.method} ${targetPath} HTTP/${req.httpVersion}`];
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const key = req.rawHeaders[i];
            let val = req.rawHeaders[i + 1];
            if (key.toLowerCase() === 'host') {
              val = `127.0.0.1:${active.port}`;
            }
            headerLines.push(`${key}: ${val}`);
          }
          upstream.write(headerLines.join('\r\n') + '\r\n\r\n');
          if (head && head.length > 0) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });

        upstream.on('error', () => {
          try { socket.destroy(); } catch {}
        });
        socket.on('error', () => {
          try { upstream.destroy(); } catch {}
        });
      } catch {
        try { socket.destroy(); } catch {}
      }
    });

    console.log(`===============================================`);
    console.log(` CoderHarbor API Server running on port ${config.port}`);
    console.log(` Mode: ${config.nodeEnv}`);
    console.log(` Health Check: http://localhost:${config.port}/api/health`);
    console.log(` Purchasing Pipeline: [ COMING SOON ]`);
    console.log(`===============================================`);

    const shutdown = async (signal) => {
      console.log(`\nReceived ${signal}. Gracefully closing server...`);
      server.close(async () => {
        console.log('HTTP server closed.');
        try {
          await prisma.$disconnect();
          console.log('Database disconnected.');
        } catch (_) {}
        process.exit(0);
      });
      setTimeout(() => {
        console.error('Force exiting after timeout.');
        process.exit(0);
      }, 3000).unref();
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`\n[PORT OCCUPIED] Port ${config.port} is already being used by an active process.`);
        console.error(`To release port ${config.port}, run: fuser -k ${config.port}/tcp or killall -9 node\n`);
      } else {
        console.error('Server error:', err);
      }
      process.exit(1);
    });
  } catch (error) {
    console.error('Fatal: Failed to connect to database or start server:', error);
    process.exit(1);
  }
};

startServer();

