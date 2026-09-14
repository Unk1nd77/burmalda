import { SandPhysics } from './sand-physics.mjs';
const simulation=new SandPhysics();
let generation=0;
self.onmessage=({data})=>{
  if(data.type==='reset') { generation=data.generation; simulation.reset(data.fill); }
  if(data.generation!==generation) return;
  if(data.type==='add') simulation.add();
  if(data.type==='step') {
    const start=simulation.pose.angle;
    for(let n=0;n<data.steps;n++) simulation.step(1/45,start+(data.angle-start)*(n+1)/data.steps);
  }
  const positions=simulation.positions.slice(0,simulation.count*3);
  self.postMessage({generation,positions,count:simulation.count,escaped:simulation.escaped,
    overflow:simulation.overflow,angle:simulation.pose.angle,type:data.type},[positions.buffer]);
};
