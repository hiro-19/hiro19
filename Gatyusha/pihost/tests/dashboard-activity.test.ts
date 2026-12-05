import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {readDashboardActivity,dashboardQuery,DashboardQueryError} from '../src/domains/observability/dashboard-activity.ts';

test('dashboard calendar counts real findings by Shanghai date, paginates details and separates task states', async () => {
  const pool = new Pool({connectionString:loadConfig().database.dsn}), db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`CREATE TEMP TABLE tasks(id bigint,name text,description text,kind text,deleted_at timestamptz,archived boolean,status text,paused boolean,queued boolean,created_at timestamptz,completed_at timestamptz,updated_at timestamptz);
      CREATE TEMP TABLE findings(id bigint,task_id bigint,name text,vulnclass text,severity text,created_at timestamptz);
      INSERT INTO tasks VALUES(1,'主任务','','pentest',NULL,FALSE,'running',TRUE,FALSE,now(),NULL,now()),
       (2,'业务建模','','modeling',NULL,FALSE,'done',FALSE,FALSE,now(),now(),now()),
       (3,'归档任务','','pentest',NULL,TRUE,'done',FALSE,FALSE,now()-interval '100 days',now(),now()),
       (4,'删除任务','','pentest',now(),FALSE,'running',FALSE,FALSE,now(),NULL,now()),
       (5,'排队任务','','pentest',NULL,FALSE,'created',FALSE,TRUE,now(),NULL,now());`);
    const dates = (await db.query(`SELECT to_char((now() AT TIME ZONE 'Asia/Shanghai')::date,'YYYY-MM-DD') today,to_char((now() AT TIME ZONE 'Asia/Shanghai')::date-1,'YYYY-MM-DD') yesterday`)).rows[0];
    await db.query(`INSERT INTO findings VALUES
      (1,1,'跨日前','','high',($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')-interval '1 second'),
      (2,1,'跨日后','','critical',$1::date::timestamp AT TIME ZONE 'Asia/Shanghai'),
      (3,1,'日末','','medium',(($1::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')-interval '1 second'),
      (4,1,'未来','','low',($1::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai');
      `, [dates.today]);
    await db.query(`INSERT INTO findings SELECT i,1,'发现 '||i,'','low',($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')+interval '1 hour' FROM generate_series(10,34) i`, [dates.today]);
    const data = await readDashboardActivity(db,new URLSearchParams({days:'7'}));
    assert.equal(data.summary.findings.total,28);
    assert.equal(data.summary.findings.high_risk,2);
    assert.equal(data.daily.length,7);
    assert.equal(data.daily.find(d => d.date===dates.today)?.findings,27);
    assert.equal(data.daily.find(d => d.date===dates.yesterday)?.findings,1);
    assert.equal(data.daily.reduce((n,d) => n+d.findings,0),data.summary.findings.total);
    assert.deepEqual(data.summary.tasks,{total:3,created:2,completed:1});
    assert.deepEqual(Object.fromEntries(data.states.map(s => [s.state,s.count])),{archived:1,paused:1,queued:1});
    assert.ok(data.recent_tasks.every(t => ['1','5'].includes(t.id)));
    const ids = new Set<string>();
    for(let page=1;page<=3;page++) {
      const detail = await readDashboardActivity(db,new URLSearchParams({days:'7',date:dates.today,page:String(page)}));
      assert.equal(detail.findings.total,27);
      for(const finding of detail.findings.items) {assert.ok(!ids.has(finding.id));ids.add(finding.id);}
    }
    assert.equal(ids.size,27);
    assert.ok(!ids.has('1')&&!ids.has('4'));
    const empty = await readDashboardActivity(db,new URLSearchParams({days:'7',date:data.daily[0].date}));
    assert.equal(empty.findings.total,0);assert.deepEqual(empty.findings.items,[]);
    await assert.rejects(readDashboardActivity(db,new URLSearchParams({days:'7',date:'2000-01-01'})),DashboardQueryError);
  } finally {await db.query('ROLLBACK');db.release();await pool.end();}
});

test('dashboard rejects invalid dates and unbounded pagination inputs', () => {
  for(const values of [{date:'2026-02-30'},{date:"2026-01-01' OR 1=1"},{days:'-1'},{days:'1.5'},{page:'1e30'},{page:'0'}]) {
    assert.throws(() => dashboardQuery(new URLSearchParams(values)),DashboardQueryError);
  }
});
