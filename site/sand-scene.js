import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PROFILE, FLOOR, jarPose } from './sand-physics.mjs';
import { CELL, MAX_GRAINS } from './cellular-sand.mjs';

const palette=[0xe0b971,0xe9c27b,0xd0a258,0xe5bb70,0xf0cb86,0xd9af66];
export class SandScene {
  constructor(canvas, callbacks={}) {
    this.callbacks=callbacks; this.generation=0; this.busy=false;
    this.count=0; this.time=0; this.falling=false; this.finished=false;
    this.colors=new Map(); this.elapsed=0; this.previousFrame=performance.now();
    this.renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:true});
    this.renderer.setPixelRatio(Math.min(devicePixelRatio,1.75));
    this.renderer.outputColorSpace=THREE.SRGBColorSpace;
    this.renderer.toneMapping=THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure=1.1;
    this.scene=new THREE.Scene();
    this.camera=new THREE.PerspectiveCamera(38,1,.1,40);
    this.camera.position.set(.8,1.25,7.4);
    this.controls=new OrbitControls(this.camera,canvas);
    this.controls.target.set(0,-.05,0);
    this.controls.enablePan=false; this.controls.enableDamping=true;
    this.controls.minDistance=6; this.controls.maxDistance=12;
    this.controls.minPolarAngle=.35; this.controls.maxPolarAngle=Math.PI*.49;
    this.controls.addEventListener('start',()=>canvas.closest('.jar-stage').classList.add('interacted'));
    this.scene.add(new THREE.HemisphereLight(0xfff3dd,0x607678,2.1));
    const key=new THREE.DirectionalLight(0xffedce,2.6);
    key.position.set(-3,7,5); this.scene.add(key);
    const fill=new THREE.DirectionalLight(0xc4eaff,1.4);
    fill.position.set(4,2,-4); this.scene.add(fill);

    // The table and the collider share exactly the same world-space height.
    const floor=new THREE.Mesh(new THREE.CircleGeometry(9,96),new THREE.MeshStandardMaterial({
      color:0x1d2b2c,roughness:.88,metalness:.08}));
    floor.rotation.x=-Math.PI/2; floor.position.y=FLOOR; this.scene.add(floor);
    const ring=new THREE.Mesh(new THREE.RingGeometry(3.9,3.915,128),
      new THREE.MeshBasicMaterial({color:0x7ba6a4,transparent:true,opacity:.18,side:THREE.DoubleSide}));
    ring.rotation.x=-Math.PI/2; ring.position.y=FLOOR+.003; this.scene.add(ring);

    this.jar=new THREE.Group(); this.scene.add(this.jar);
    const glassGeometry=new THREE.LatheGeometry(PROFILE.map(([r,y])=>new THREE.Vector2(r,y)),96);
    const glass=new THREE.Mesh(glassGeometry,new THREE.ShaderMaterial({
      transparent:true,depthWrite:false,side:THREE.FrontSide,
      vertexShader:`varying vec3 vNormal; varying vec3 vEye;
        void main(){vec4 p=modelViewMatrix*vec4(position,1.);vNormal=normalize(normalMatrix*normal);
        vEye=normalize(-p.xyz);gl_Position=projectionMatrix*p;}`,
      fragmentShader:`varying vec3 vNormal; varying vec3 vEye;
        void main(){vec3 n=normalize(vNormal); float f=pow(1.-abs(dot(n,normalize(vEye))),3.5);
        float strip=pow(max(0.,dot(n,normalize(vec3(-.78,.18,.6)))),100.);
        float strip2=pow(max(0.,dot(n,normalize(vec3(.91,.07,.41)))),160.);
        float alpha=.018+f*.56+strip*.55+strip2*.32;
        gl_FragColor=vec4(mix(vec3(.65,.88,.91),vec3(1.),strip+f*.6),alpha);}`,
    }));
    glass.renderOrder=10; this.jar.add(glass);
    const rimMaterial=new THREE.MeshBasicMaterial({color:0xe5ffff,transparent:true,opacity:.6,depthWrite:false});
    for(const [radius,tube,y] of [[.8,.052,1.68],[.745,.012,1.675],[1.2,.04,-1.605]]) {
      const rim=new THREE.Mesh(new THREE.TorusGeometry(radius,tube,12,96),rimMaterial);
      rim.rotation.x=Math.PI/2; rim.position.y=y; rim.renderOrder=11; this.jar.add(rim);
    }
    // Each point is one occupied simulation cell: dense pixels, no sphere meshes.
    const geometry=new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(MAX_GRAINS*3),3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color',new THREE.BufferAttribute(new Float32Array(MAX_GRAINS*3),3));
    geometry.setDrawRange(0,0);
    this.grains=new THREE.Points(geometry,new THREE.PointsMaterial({
      size:CELL*1.2,sizeAttenuation:true,vertexColors:true,toneMapped:false,
    }));
    this.grains.frustumCulled=false;this.scene.add(this.grains);this.coloredCount=0;this.visibleCount=0;
    this.worker=new Worker(new URL('./sand-worker.js',import.meta.url),{type:'module'});
    this.worker.onmessage=({data})=>this.receive(data);
    this.worker.onerror=()=>{this.failed=true;callbacks.error?.('Не удалось запустить физику. Обновите страницу.');};
    new ResizeObserver(()=>{
      const w=canvas.clientWidth,h=canvas.clientHeight;
      if(!w||!h)return;
      this.renderer.setSize(w,h,false); this.camera.aspect=w/h; this.camera.updateProjectionMatrix();
    }).observe(canvas);
    this.frame=this.frame.bind(this); requestAnimationFrame(this.frame);
  }

  reset(fill=.36) {
    this.generation++; this.time=0; this.elapsed=0; this.falling=false; this.finished=false;
    this.failed=false; this.count=0; this.positions=null; this.before=null; this.visibleCount=0;this.coloredCount=0;this.grains.geometry.setDrawRange(0,0);
    this.colors.clear(); this.busy=true; this.controls.enabled=true;
    this.camera.position.set(.8,1.25,7.4); this.controls.target.set(0,-.05,0);
    this.worker.postMessage({type:'reset',generation:this.generation,fill});
  }

  add(mine=false) {
    if(this.failed||this.falling)return null;
    const index=this.count++;
    const color=mine?0xf3d48d:palette[index%palette.length];
    this.colors.set(index,color);
    this.worker.postMessage({type:'add',generation:this.generation});
    return '#'+color.toString(16).padStart(6,'0');
  }

  tip() {
    if(this.falling)return;
    this.falling=true; this.time=0; this.controls.enabled=false;
    this.startCamera=this.camera.position.clone();
  }

  receive(data) {
    if(data.generation!==this.generation)return;
    if(data.type==='step') {this.time+=this.sentSteps/45;this.busy=false;}
    if(data.type==='reset')this.busy=false;
    this.before=this.positions; this.positions=data.positions;
    this.receivedAt=performance.now(); this.count=Math.max(this.count,data.count);
    this.visibleCount=data.count;this.grains.geometry.setDrawRange(0,data.count);
    const color=new THREE.Color(),colors=this.grains.geometry.attributes.color;
    for(let i=this.coloredCount;i<data.count;i++) {
      color.setHex(this.colors.get(i)??palette[(i*13+Math.floor(i/173))%palette.length]);
      colors.setXYZ(i,color.r,color.g,color.b);
    }
    if(data.count!==this.coloredCount)colors.needsUpdate=true;
    this.coloredCount=data.count;
    const pose=jarPose(data.angle);
    this.jar.rotation.z=data.angle; this.jar.position.set(pose.x,pose.y,0);
    this.callbacks.state?.({count:data.count,escaped:data.escaped,ready:true,reset:data.type==='reset'});
    if(data.overflow&&!this.falling)this.callbacks.overflow?.();
    if(this.falling&&this.time>10&&!this.finished) {
      this.finished=true;this.callbacks.finished?.();
    }
  }

  frame(now) {
    const dt=Math.min(.06,(now-this.previousFrame)/1000); this.previousFrame=now;
    this.elapsed=Math.min(.06,this.elapsed+dt);
    if(!this.busy&&!this.failed&&this.positions&&this.elapsed>=1/45) {
      const steps=Math.min(2,Math.floor(this.elapsed*45));this.elapsed-=steps/45;
      this.sentSteps=steps; this.busy=true;
      const t=this.falling?this.time+steps/45:0;
      const progress=THREE.MathUtils.clamp((t-.35)/2.3,0,1);
      const angle=this.falling?(progress*progress*(3-2*progress)*2.3+
        (t<.35?Math.sin(t*28)*.023:0)+(t>2.65?Math.sin((t-2.65)*17)*.035*Math.exp(-(t-2.65)*3):0)):0;
      this.worker.postMessage({type:'step',generation:this.generation,steps,angle});
    }
    if(this.positions) {
      const mix=Math.min(1,(now-this.receivedAt)/32);
      const positions=this.grains.geometry.attributes.position;
      for(let k=0;k<this.visibleCount*3;k++) {
        positions.array[k]=this.before&&k<this.before.length?
          this.before[k]+(this.positions[k]-this.before[k])*mix:this.positions[k];
      }
      positions.needsUpdate=true;
    }
    if(this.falling) {
      const blend=Math.min(1,this.time/2.2);
      this.camera.position.lerpVectors(this.startCamera,new THREE.Vector3(.5,3.7,9.5),blend);
      this.controls.target.set(0,-.25,0);
    }
    this.controls.update();this.renderer.render(this.scene,this.camera);
    requestAnimationFrame(this.frame);
  }
}
