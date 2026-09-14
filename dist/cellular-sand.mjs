import { FLOOR, jarPose, innerRadius } from './sand-physics.mjs';
export const CELL=.045;
export const MAX_GRAINS=270000;
export const CAPACITY=198000;
const NX=224,NY=144,NZ=136,OX=-5.04,OZ=-3.06;
const key=(x,y,z)=>x+NX*(y+NY*z);
const sides=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]];
export class CellularSand {
  constructor() {
    this.grid=new Int32Array(NX*NY*NZ);
    this.x=new Int16Array(MAX_GRAINS);this.y=new Int16Array(MAX_GRAINS);this.z=new Int16Array(MAX_GRAINS);
    this.phase=new Uint8Array(MAX_GRAINS);
    this.next=new Int32Array(MAX_GRAINS);this.rows=new Int32Array(NY);
    this.positions=new Float32Array(MAX_GRAINS*3);
    this.target=new Int16Array(MAX_GRAINS*3);
    this.count=0;this.escaped=0;this.tick=0;this.pose=jarPose(0);this.overflow=false;
  }
  local(x,y,z) {
    const wx=OX+(x+.5)*CELL-this.pose.x,wy=FLOOR+(y+.5)*CELL-this.pose.y;
    return [this.pose.c*wx+this.pose.s*wy,-this.pose.s*wx+this.pose.c*wy,OZ+(z+.5)*CELL];
  }
  interior(x,y,z) {
    const [lx,ly,lz]=this.local(x,y,z);
    return ly>=-1.5+CELL/2&&ly<=1.68&&lx*lx+lz*lz<(innerRadius(ly).radius-CELL*.55)**2;
  }
  allowed(i,x,y,z) {
    if(x<1||x>=NX-1||y<0||y>=NY-1||z<1||z>=NZ-1||this.grid[key(x,y,z)])return false;
    const [lx,ly,lz]=this.local(x,y,z),r2=lx*lx+lz*lz;
    if(this.phase[i]===1) {
      if(ly>1.68)return r2<.74*.74;
      return ly>=-1.5+CELL/2&&r2<(innerRadius(ly).radius-CELL*.55)**2;
    }
    // A finite shell blocks returning/outside grains, with an open mouth.
    if(ly>1.7||ly< -1.65)return true;
    const radius=innerRadius(ly).radius;
    if(ly< -1.5 && r2<radius*radius)return false;
    return r2<(radius-CELL*.55)**2||r2>(radius+.08+CELL*.55)**2;
  }
  move(i,x,y,z) {
    this.grid[key(this.x[i],this.y[i],this.z[i])]=0;
    this.x[i]=x;this.y[i]=y;this.z[i]=z;this.grid[key(x,y,z)]=i+1;
    const [lx,ly,lz]=this.local(x,y,z);
    if(this.phase[i]===0&&ly<1.66&&lx*lx+lz*lz<.7*.7)this.phase[i]=1;
    if(this.phase[i]===1&&ly>1.68) {
      this.phase[i]=2;this.escaped++;
      if(Math.abs(this.pose.angle)<.1)this.overflow=true;
    }
  }
  reset(fill=.36) {
    this.grid.fill(0);this.phase.fill(0);this.pose=jarPose(0);
    this.count=0;this.escaped=0;this.tick=0;this.overflow=false;
    for(let y=0;y<NY;y++) {
      const wy=FLOOR+(y+.5)*CELL-this.pose.y;
      if(wy< -1.5||wy> -1.5+3.1*fill+.22)continue;
      for(let z=35;z<102;z++)for(let x=78;x<146;x++) {
        const lx=OX+(x+.5)*CELL,lz=OZ+(z+.5)*CELL;
        const mound=.22*Math.max(0,1-(lx*lx+lz*lz)/1.8);
        if(wy> -1.5+3.1*fill+mound||!this.interior(x,y,z))continue;
        const i=this.count++;this.x[i]=x;this.y[i]=y;this.z[i]=z;
        this.phase[i]=1;this.grid[key(x,y,z)]=i+1;
      }
    }
    this.writePositions();return this.count;
  }
  add() {
    if(this.count>=MAX_GRAINS)return -1;
    const i=this.count,x=Math.floor((-OX+(Math.sin(i*3.73)*.35))/CELL);
    const z=Math.floor((-OZ+Math.cos(i*4.17)*.3)/CELL);
    let y=Math.floor((2.13-FLOOR)/CELL);
    while(y<NY-1&&this.grid[key(x,y,z)])y++;
    if(y>=NY-1)return -1;
    this.count++;this.x[i]=x;this.y[i]=y;this.z[i]=z;this.phase[i]=0;
    this.grid[key(x,y,z)]=i+1;return i;
  }
  relocate(i) {
    const [lx,ly,lz]=this.local(this.x[i],this.y[i],this.z[i]);
    const y=Math.max(-1.5+CELL,ly),radius=innerRadius(y).radius-CELL;
    const r=Math.hypot(lx,lz),ratio=Math.min(1,radius/Math.max(r,.0001));
    const wx=this.pose.x+this.pose.c*lx*ratio-this.pose.s*y;
    const wy=this.pose.y+this.pose.s*lx*ratio+this.pose.c*y;
    const cx=Math.floor((wx-OX)/CELL),cy=Math.floor((wy-FLOOR)/CELL),cz=Math.floor((lz*ratio-OZ)/CELL);
    for(let range=0;range<=4;range++)for(let dy=-range;dy<=range;dy++)
      for(let dx=-range;dx<=range;dx++)for(let dz=-range;dz<=range;dz++) {
        if(Math.max(Math.abs(dx),Math.abs(dy),Math.abs(dz))!==range)continue;
        if(this.allowed(i,cx+dx,cy+dy,cz+dz)) {this.move(i,cx+dx,cy+dy,cz+dz);return;}
      }
  }
  step(angle=this.pose.angle) {
    const rotating=Math.abs(angle-this.pose.angle)>.00001;
    if(rotating) {
      const old=this.pose,p=jarPose(angle);
      // Re-rasterize contained cells for the small rigid wall movement, then let
      // the cellular gravity pass redistribute the pile. Clear first to avoid
      // searching through a packed, stale occupancy grid during rotation.
      for(let i=0;i<this.count;i++)if(this.phase[i]===1) {
        const wx=OX+(this.x[i]+.5)*CELL-old.x,wy=FLOOR+(this.y[i]+.5)*CELL-old.y;
        const lx=old.c*wx+old.s*wy,ly=-old.s*wx+old.c*wy;
        this.target[i*3]=Math.floor((p.x+p.c*lx-p.s*ly-OX)/CELL);
        this.target[i*3+1]=Math.floor((p.y+p.s*lx+p.c*ly-FLOOR)/CELL);
        this.target[i*3+2]=this.z[i];
        this.grid[key(this.x[i],this.y[i],this.z[i])]=0;
      }
      this.pose=p;
      for(let i=0;i<this.count;i++)if(this.phase[i]===1) {
        const x=this.target[i*3],y=this.target[i*3+1],z=this.target[i*3+2];
        let placed=false;
        search: for(let r=0;r<=3;r++)for(let dy=-r;dy<=r;dy++)for(let dx=-r;dx<=r;dx++)for(let dz=-r;dz<=r;dz++) {
          if(Math.max(Math.abs(dx),Math.abs(dy),Math.abs(dz))!==r)continue;
          if(this.allowed(i,x+dx,y+dy,z+dz)) {
            this.x[i]=x+dx;this.y[i]=y+dy;this.z[i]=z+dz;
            this.grid[key(x+dx,y+dy,z+dz)]=i+1;placed=true;break search;
          }
        }
        if(!placed) {
          // Very rare quantization congestion: find the nearest unoccupied
          // cell rather than merging or deleting grains.
          search: for(let r=4;r<24;r++)for(let dy=-r;dy<=r;dy++)for(let dx=-r;dx<=r;dx++) {
            for(const dz of [-r,r])if(this.allowed(i,x+dx,y+dy,z+dz)) {
              this.x[i]=x+dx;this.y[i]=y+dy;this.z[i]=z+dz;
              this.grid[key(x+dx,y+dy,z+dz)]=i+1;placed=true;break search;
            }
          }
        }
        if(!placed) {
          // Raster rounding can crowd an edge; use remaining vessel space.
          search: for(let yy=0;yy<NY-1;yy++)for(let zz=35;zz<102;zz++)for(let xx=30;xx<195;xx++) {
            if(this.allowed(i,xx,yy,zz)&&this.interior(xx,yy,zz)) {
              this.x[i]=xx;this.y[i]=yy;this.z[i]=zz;
              this.grid[key(xx,yy,zz)]=i+1;placed=true;break search;
            }
          }
        }
        if(!placed)throw new Error('No free cell for rotated sand');
      }
    } else this.pose=jarPose(angle);
    this.rows.fill(-1);
    for(let i=0;i<this.count;i++) {const y=this.y[i];this.next[i]=this.rows[y];this.rows[y]=i;}
    // Bottom-to-top update: each grain falls by one cell or rolls diagonally
    // into a free cell. Occupancy is exclusive; no pairwise contact solver.
    for(let row=1;row<NY;row++)for(let i=this.rows[row];i>=0;i=this.next[i]) {
      const x=this.x[i],y=this.y[i],z=this.z[i];
      if(this.allowed(i,x,y-1,z)){this.move(i,x,y-1,z);continue;}
      const offset=(i+this.tick*3)%8;
      let moved=false;
      for(let j=0;j<8;j++) {
        const [dx,dz]=sides[(j+offset)%8];
        if(this.allowed(i,x+dx,y-1,z+dz)) {this.move(i,x+dx,y-1,z+dz);moved=true;break;}
      }
      if(!moved)for(let j=0;j<4;j++) {
        const [dx,dz]=sides[(j+offset)%4];
        if(this.allowed(i,x+dx,y,z+dz)&&this.allowed(i,x+2*dx,y-1,z+2*dz)) {
          this.move(i,x+2*dx,y-1,z+2*dz);moved=true;break;
        }
      }
      if(!moved&&this.phase[i]===0&&this.tick>90&&this.local(x,y,z)[1]>1.62)this.overflow=true;
    }
    this.tick++;this.writePositions();
  }
  writePositions() {
    for(let i=0;i<this.count;i++) {
      this.positions[i*3]=OX+(this.x[i]+.5)*CELL;
      this.positions[i*3+1]=FLOOR+(this.y[i]+.5)*CELL;
      this.positions[i*3+2]=OZ+(this.z[i]+.5)*CELL;
    }
  }
}
