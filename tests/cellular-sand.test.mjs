import test from 'node:test';
import assert from 'node:assert/strict';
import {CellularSand,CELL} from '../dist/cellular-sand.mjs';
import {FLOOR,PROFILE,jarPose} from '../dist/sand-physics.mjs';

test('cellular sand keeps exclusive occupancy and one throw adds one cell',()=>{
  const m=new CellularSand(),initial=m.reset(.36);
  assert.ok(initial>60000);
  for(let i=0;i<60;i++)m.step();
  assert.equal(m.escaped,0);
  const grain=m.add();assert.equal(m.count,initial+1);
  const start=m.y[grain];
  for(let i=0;i<150;i++)m.step();
  assert.ok(m.y[grain]<start-20);
  assert.equal(m.phase[grain],1);
  const occupied=m.grid.reduce((n,v)=>n+(v!==0),0);
  assert.equal(occupied,m.count);
});

test('rotating jar stays above table and individual sand cells spill without disappearing',()=>{
  const m=new CellularSand(),count=m.reset(.36);
  let maxDuration=0;
  for(let i=0;i<450;i++) {
    const angle=Math.min(2.3,i/120*2.3),start=performance.now();
    m.step(angle);maxDuration=Math.max(maxDuration,performance.now()-start);
    const pose=jarPose(angle);
    for(const [r,y] of PROFILE)assert.ok(pose.y+y*pose.c-Math.abs(pose.s)*(r+.06)>=FLOOR-.0001);
  }
  assert.equal(m.count,count);
  assert.equal(m.grid.reduce((n,v)=>n+(v!==0),0),count);
  assert.ok(m.escaped>1000,'neck must allow an observable stream of sand');
  for(let i=0;i<count;i++)assert.ok(m.positions[i*3+1]>=FLOOR+CELL/2-.00001);
  console.log(`Cells: ${count}; spilled: ${m.escaped}; slowest step: ${maxDuration.toFixed(1)} ms`);
  m.reset(.24);assert.equal(m.escaped,0);assert.equal(m.pose.angle,0);
});
