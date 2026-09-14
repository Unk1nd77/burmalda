// Position-based granular dynamics. Every rendered grain has a persistent body.
// World-space gravity stays vertical while the open jar collider rotates.
export const RADIUS = 0.056;
export const DIAMETER = RADIUS * 2;
export const MAX_PARTICLES = 26000;
export const NOMINAL_CAPACITY = Math.round(6500 * (.076 / RADIUS) ** 3);
export const FLOOR = -1.72;
export const PROFILE = [[1.19,-1.63],[1.38,-1.57],[1.5,-1.38],[1.52,-1.12],
  [1.52,.72],[1.45,.98],[1.1,1.28],[.83,1.45],[.8,1.68]];

export function jarPose(angle) {
  const s = Math.sin(angle), c = Math.cos(angle);
  let low = Infinity;
  for (const [r,y] of PROFILE) low = Math.min(low, y*c-Math.abs(s)*(r+.06));
  return {angle, s, c, x: 1.08*s, y: FLOOR-low+.008};
}

export function innerRadius(y) {
  for (let i=1; i<PROFILE.length; i++) {
    if (y<=PROFILE[i][1]) {
      const [r0,y0]=PROFILE[i-1], [r1,y1]=PROFILE[i];
      const slope=(r1-r0)/(y1-y0);
      return {radius:r0+(Math.max(y,y0)-y0)*slope-.055, slope};
    }
  }
  return {radius:.745,slope:0};
}

// A bounded linked-cell grid avoids O(n²) grain/grain collision checks.
const CELL=DIAMETER*1.03;
const NX=Math.ceil(12.6/CELL)+3, NY=Math.ceil(8.5/CELL)+3, NZ=Math.ceil(8.8/CELL)+3;
const OX=6.3, OY=2.1, OZ=4.4;
export class SandPhysics {
  constructor() {
    this.positions=new Float32Array(MAX_PARTICLES*3);
    this.previous=new Float32Array(MAX_PARTICLES*3);
    this.velocity=new Float32Array(MAX_PARTICLES*3);
    this.phase=new Uint8Array(MAX_PARTICLES); // 0 entering, 1 contained, 2 spilled
    this.age=new Float32Array(MAX_PARTICLES);
    this.head=new Int32Array(NX*NY*NZ);
    this.next=new Int32Array(MAX_PARTICLES);
    this.pose=jarPose(0);
    this.count=0;
    this.escaped=0;
    this.overflow=false;
    this.tick=0;
  }

  reset(fill=.72) {
    this.count=0; this.escaped=0; this.overflow=false; this.tick=0;
    this.velocity.fill(0); this.phase.fill(0); this.age.fill(0); this.pose=jarPose(0);
    // Close-packed staggered layers seed thousands of distinct contacting grains.
    const dy=DIAMETER*Math.sqrt(2/3), dz=DIAMETER*Math.sqrt(3)/2;
    const top=-1.48+3.08*fill;
    const columns=Math.ceil(1.52/DIAMETER)+1;
    const rows=Math.ceil(1.52/dz)+1;
    let layer=0;
    for(let y=-1.49+RADIUS; y<top; y+=dy,layer++) {
      const limit=innerRadius(y).radius-RADIUS-.006;
      for(let row=-rows;row<=rows;row++) for(let col=-columns;col<=columns;col++) {
        const x=(col+((row&1)*.5)+(layer&1)*.5)*DIAMETER;
        const z=row*dz+(layer&1)*dz/3;
        if(x*x+z*z>limit*limit) continue;
        const i=this.count++, k=i*3;
        this.positions[k]=x; this.positions[k+1]=y+this.pose.y; this.positions[k+2]=z;
        this.phase[i]=1;
      }
    }
    this.previous.set(this.positions);
    return this.count;
  }

  add() {
    if(this.count>=MAX_PARTICLES) return -1;
    const i=this.count++, k=i*3;
    const x=(Math.sin(i*4.137)*.36), z=Math.cos(i*7.13)*.32;
    const p=this.pose;
    this.positions[k]=p.x+p.c*x-p.s*2.12;
    this.positions[k+1]=p.y+p.s*x+p.c*2.12;
    this.positions[k+2]=z;
    this.previous.set(this.positions.subarray(k,k+3),k);
    this.velocity[k]=0; this.velocity[k+1]=-.25; this.velocity[k+2]=0;
    this.phase[i]=0;
    this.age[i]=0;
    return i;
  }

  constrain(i) {
    const k=i*3, a=this.positions, p=this.pose;
    let dx=a[k]-p.x, dy=a[k+1]-p.y;
    let x=p.c*dx+p.s*dy, y=-p.s*dx+p.c*dy, z=a[k+2];
    let radial=Math.hypot(x,z);
    if(this.phase[i]===0 && y<1.66 && radial<.745-RADIUS) this.phase[i]=1;
    if(this.phase[i]===1) {
      if(y>1.7+RADIUS && radial<.82) {
        this.phase[i]=2;
        this.escaped++;
        if(Math.abs(p.angle)<.15) this.overflow=true;
      } else {
        y=Math.max(-1.5+RADIUS,y);
        const wall=innerRadius(y);
        const penetration=radial+RADIUS-wall.radius;
        if(penetration>0 && radial>0) {
          const correction=penetration/(1+wall.slope*wall.slope);
          x-=x/radial*correction;
          z-=z/radial*correction;
          y+=wall.slope*correction;
        }
        a[k]=p.x+p.c*x-p.s*y;
        a[k+1]=p.y+p.s*x+p.c*y;
        a[k+2]=z;
      }
    }
    // Escaped grains also collide with the exterior shell if they fall back on it.
    if(this.phase[i]===2 && y>-1.56 && y<1.68 && radial>0) {
      const wall=innerRadius(y);
      const outside=wall.radius+.08;
      if(radial>wall.radius-RADIUS && radial<outside+RADIUS) {
        const correction=(outside+RADIUS-radial)/(1+wall.slope*wall.slope);
        x+=x/radial*correction; z+=z/radial*correction; y-=wall.slope*correction;
        a[k]=p.x+p.c*x-p.s*y; a[k+1]=p.y+p.s*x+p.c*y; a[k+2]=z;
      }
    }
    if(a[k+1]<FLOOR+RADIUS) a[k+1]=FLOOR+RADIUS;
    a[k]=Math.max(-5.9,Math.min(5.9,a[k]));
    a[k+2]=Math.max(-4.1,Math.min(4.1,a[k+2]));
  }

  step(dt=1/45,angle=this.pose.angle) {
    this.pose=jarPose(angle);
    const a=this.positions, old=this.previous, v=this.velocity;
    for(let i=0;i<this.count;i++) {
      const k=i*3;
      this.age[i]+=dt;
      old[k]=a[k]; old[k+1]=a[k+1]; old[k+2]=a[k+2];
      v[k+1]-=9.8*dt;
      a[k]+=v[k]*dt; a[k+1]+=v[k+1]*dt; a[k+2]+=v[k+2]*dt;
      this.constrain(i);
      if(this.phase[i]===0 && this.age[i]>2 && Math.abs(angle)<.15 &&
        a[k+1]>this.pose.y+1.6 && Math.abs(v[k+1])<.4) this.overflow=true;
    }
    for(let iteration=0;iteration<3;iteration++) {
      this.head.fill(-1);
      for(let i=0;i<this.count;i++) {
        const k=i*3;
        const x=Math.max(1,Math.min(NX-2,Math.floor((a[k]+OX)/CELL)));
        const y=Math.max(1,Math.min(NY-2,Math.floor((a[k+1]+OY)/CELL)));
        const z=Math.max(1,Math.min(NZ-2,Math.floor((a[k+2]+OZ)/CELL)));
        const cell=x+NX*(y+NY*z);
        this.next[i]=this.head[cell]; this.head[cell]=i;
      }
      for(let i=0;i<this.count;i++) {
        const k=i*3;
        const cx=Math.max(1,Math.min(NX-2,Math.floor((a[k]+OX)/CELL)));
        const cy=Math.max(1,Math.min(NY-2,Math.floor((a[k+1]+OY)/CELL)));
        const cz=Math.max(1,Math.min(NZ-2,Math.floor((a[k+2]+OZ)/CELL)));
        for(let zz=-1;zz<=1;zz++) for(let yy=-1;yy<=1;yy++) for(let xx=-1;xx<=1;xx++) {
          let j=this.head[cx+xx+NX*(cy+yy+NY*(cz+zz))];
          while(j>=0) {
            if(j<i) {
              const q=j*3;
              const dx=a[k]-a[q],dy=a[k+1]-a[q+1],dz=a[k+2]-a[q+2];
              const d2=dx*dx+dy*dy+dz*dz;
              if(d2<DIAMETER*DIAMETER && d2>1e-12) {
                const d=Math.sqrt(d2), correction=(DIAMETER-d)*.5/d;
                a[k]+=dx*correction; a[k+1]+=dy*correction; a[k+2]+=dz*correction;
                a[q]-=dx*correction; a[q+1]-=dy*correction; a[q+2]-=dz*correction;
              }
            }
            j=this.next[j];
          }
        }
      }
      for(let i=0;i<this.count;i++) this.constrain(i);
    }
    for(let i=0;i<this.count;i++) {
      const k=i*3;
      const friction=a[k+1]<FLOOR+RADIUS+.003 ? .78 : .97;
      for(let c=0;c<3;c++) v[k+c]=Math.max(-5,Math.min(5,(a[k+c]-old[k+c])/dt))*friction;
    }
    this.tick++;
  }
}
