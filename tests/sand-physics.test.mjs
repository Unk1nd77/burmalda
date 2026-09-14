import test from 'node:test';
import assert from 'node:assert/strict';
import {SandPhysics,jarPose,PROFILE,FLOOR,RADIUS} from '../dist/sand-physics.mjs';

test('jar body remains above the table throughout the fall, including overshoot',()=>{
  for(let angle=-.04;angle<1.91;angle+=.002) {
    const pose=jarPose(angle);
    for(const [radius,y] of PROFILE) {
      const lowest=pose.y+y*pose.c-Math.abs(pose.s)*(radius+.06);
      assert.ok(lowest>=FLOOR-.0001,`angle ${angle} penetrates the table`);
    }
  }
});

test('thousands of grains remain contained; one throw adds one moving body',()=>{
  const simulation=new SandPhysics();
  const original=simulation.reset(.78);
  assert.ok(original>5000);
  for(let i=0;i<90;i++)simulation.step();
  assert.equal(simulation.escaped,0);
  const index=simulation.add(), spawnY=simulation.positions[index*3+1];
  assert.equal(simulation.count,original+1);
  for(let i=0;i<135;i++)simulation.step();
  assert.ok(simulation.positions[index*3+1]<spawnY-.5,'new grain must fall');
  assert.equal(simulation.phase[index],1,'new grain must enter the jar');
  assert.equal(simulation.escaped,0,'upright glass must contain the sand');
});

test('tilting pours individual grains through the neck, conserves them and collides with table',()=>{
  const simulation=new SandPhysics();
  const original=simulation.reset(.78);
  for(let i=0;i<450;i++) {
    const previous=simulation.phase.slice(0,original);
    simulation.step(1/45,Math.min(1.85,i/105*1.85));
    for(let j=0;j<original;j++) {
      const k=j*3;
      assert.ok(Number.isFinite(simulation.positions[k]));
      assert.ok(simulation.positions[k+1]>=FLOOR+RADIUS-.00001,'grain tunneled below table');
      if(previous[j]===1&&simulation.phase[j]===2) {
        const pose=simulation.pose;
        const localY=-pose.s*(simulation.positions[k]-pose.x)+pose.c*(simulation.positions[k+1]-pose.y);
        assert.ok(localY>1.65,'contained grain escaped through a closed wall');
      }
    }
  }
  assert.equal(simulation.count,original);
  assert.ok(simulation.escaped>original*.35,`only ${simulation.escaped} grains escaped`);
  let escapedOnTable=0;
  for(let i=0;i<original;i++) if(simulation.phase[i]===2&&simulation.positions[i*3+1]<FLOOR+.5)escapedOnTable++;
  assert.ok(escapedOnTable>original*.2,'spilled grains must accumulate on the table');
  console.log(`Pour: ${simulation.escaped}/${original}; near table: ${escapedOnTable}`);
  simulation.reset(.28);
  assert.equal(simulation.escaped,0);
  assert.equal(simulation.pose.angle,0);
  assert.equal(simulation.overflow,false);
});

test('a physically full neck triggers overflow after additional individual throws',()=>{
  const simulation=new SandPhysics();
  simulation.reset(.995);
  for(let i=0;i<450&&!simulation.overflow;i++) {
    if(i%9===0)simulation.add();
    simulation.step();
  }
  assert.equal(simulation.overflow,true);
});
