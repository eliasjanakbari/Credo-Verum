// Test Azure SQL connection
const sql = require('mssql');

const config = {
    server: process.env.DB_SERVER || 'credoverum-server.database.windows.net',
    database: process.env.DB_NAME || 'credoverum-free',
    user: process.env.DB_USER || 'credoverum-admin',
    password: process.env.DB_PASSWORD, // set DB_PASSWORD in your local .env or shell
    options: {
        encrypt: true,
        trustServerCertificate: false,
        enableArithAbort: true
    },
    port: 1433
};

async function testConnection() {
    try {
        console.log('Attempting to connect to Azure SQL...');
        console.log('Server:', config.server);
        console.log('Database:', config.database);
        console.log('User:', config.user);

        await sql.connect(config);
        console.log('✅ Connection successful!');
        await sql.close();
    } catch (err) {
        console.error('❌ Connection failed:', err.message);
        console.error('Error code:', err.code);
    }
}

testConnection();
