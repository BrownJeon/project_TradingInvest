/** @type {import('pm2').StartOptions} */
module.exports = {
  apps: [
    {
      name: 'tradinginvest',
      script: './node_modules/next/dist/bin/next',
      args: 'start -H 0.0.0.0 -p 3002',
      cwd: __dirname,
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: '3002',
      },
      // 로그
      out_file: `${process.env.HOME}/.node-local/tradinginvest/logs/pm2-out.log`,
      error_file: `${process.env.HOME}/.node-local/tradinginvest/logs/pm2-err.log`,
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
    },
  ],
};
