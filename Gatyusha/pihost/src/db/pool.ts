import { Pool } from "pg";
const backgroundPools=new WeakMap<Pool,Pool>(),controlPools=new WeakMap<Pool,Pool>();
export function controlPool(pool:Pool):Pool{return controlPools.get(pool)??pool;}
/** Background projection cannot occupy execution/control connections. */
export function backgroundPool(pool:Pool):Pool{return backgroundPools.get(pool)??pool;}

export function createPool(dsn: string): Pool {
  if (!dsn) {
    throw new Error("[db] 缺少 database.dsn（运行时配置文件见 /var/lib/gatyusha/config.json）");
  }
  const pool=new Pool({connectionString:dsn,max:40,connectionTimeoutMillis:20000,
    statement_timeout:30000,lock_timeout:5000,application_name:'gatyusha-execution'});
  pool.on('error',error=>console.error('[execution-db]',error.message));
  const control=new Pool({connectionString:dsn,max:4,connectionTimeoutMillis:3000,statement_timeout:5000,lock_timeout:1000,application_name:'gatyusha-control'});
  control.on('error',error=>console.error('[control-db]',error.message));controlPools.set(pool,control);
  const background=new Pool({connectionString:dsn,max:10,connectionTimeoutMillis:10000,
    statement_timeout:5000,lock_timeout:1000,application_name:'gatyusha-projection'});
  background.on('error',error=>console.error('[projection-db]',error.message));
  backgroundPools.set(pool,background);
  const end=pool.end.bind(pool);
  pool.end=(async()=>{await control.end();await background.end();await end();}) as Pool['end'];
  return pool;
}
