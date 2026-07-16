const net = require('node:net');

function tryConnection(connOptions) {
  return new Promise((resolve) => {
    const attempt = () => {
      const conn = net.createConnection(connOptions);

      conn.on('connect', () => {
        console.log(`Connected to ${connOptions.host}:${connOptions.port}`);
        conn.end();
        resolve();
      });

      conn.on('error', () => {
        conn.destroy();
        console.log(`Retrying ${connOptions.host}:${connOptions.port}...`);
        setTimeout(attempt, 300);
      });
    };

    attempt();
  });
}

(async () => {
  await Promise.all([
    tryConnection({
      host: process.env.REDIS_HOST || 'localhost',
      port: Number(process.env.REDIS_PORT) || 6379,
    }),
    tryConnection({
      host: process.env.PG_HOST || 'localhost',
      port: Number(process.env.PG_PORT) || 5433,
    }),
  ]);

  console.log('All services are ready!');
  process.exit(0);
})();
