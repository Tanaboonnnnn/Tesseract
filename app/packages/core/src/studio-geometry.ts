/** Simple bounded polygon in CCW winding. Concave plates/notches use the exact same contour in SVG and GL.
 * No holes, shader input, URL, dynamic evaluation, or user-controlled triangle counts. */
export type UV=readonly [number,number];
const cross=(a:UV,b:UV,c:UV)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
const EPS=1e-8;
function on(a:UV,b:UV,p:UV){return Math.abs(cross(a,b,p))<=EPS&&p[0]>=Math.min(a[0],b[0])-EPS&&p[0]<=Math.max(a[0],b[0])+EPS&&p[1]>=Math.min(a[1],b[1])-EPS&&p[1]<=Math.max(a[1],b[1])+EPS;}
function cuts(a:UV,b:UV,c:UV,d:UV){return (cross(a,b,c)*cross(a,b,d)<0&&cross(c,d,a)*cross(c,d,b)<0)||on(a,b,c)||on(a,b,d)||on(c,d,a)||on(c,d,b);}
export function triangles(poly:readonly UV[]):readonly [number,number,number][]|undefined {
 const n=poly.length;if(n<3||n>24||poly.some(p=>!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)||x<0||x>1)))return;
 let area=0;for(let i=0;i<n;i++){const a=poly[i]!,b=poly[(i+1)%n]!;area+=a[0]*b[1]-b[0]*a[1];if(Math.hypot(a[0]-b[0],a[1]-b[1])<EPS||Math.abs(cross(poly[(i+n-1)%n]!,a,b))<EPS)return;
  for(let j=i+1;j<n;j++){if(j===i+1||(i===0&&j===n-1))continue;if(cuts(a,b,poly[j]!,poly[(j+1)%n]!))return;}}
 if(area<EPS)return;const idx=poly.map((_,i)=>i),out:[number,number,number][]=[];
 while(idx.length>3){const at=idx.findIndex((b,i)=>{const a=idx[(i+idx.length-1)%idx.length]!,c=idx[(i+1)%idx.length]!;
  return cross(poly[a]!,poly[b]!,poly[c]!)>EPS&&!idx.some(j=>j!==a&&j!==b&&j!==c&&
   cross(poly[a]!,poly[b]!,poly[j]!)>=-EPS&&cross(poly[b]!,poly[c]!,poly[j]!)>=-EPS&&cross(poly[c]!,poly[a]!,poly[j]!)>=-EPS);});
  if(at<0)return;out.push([idx[(at+idx.length-1)%idx.length]!,idx[at]!,idx[(at+1)%idx.length]!]);idx.splice(at,1);}
 out.push([idx[0]!,idx[1]!,idx[2]!]);return out;
}
