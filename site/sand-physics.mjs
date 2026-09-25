// Shared jar geometry used by the renderer and cellular sand simulation.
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
