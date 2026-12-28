// Numeric columns in 2048-row pages. No row objects retained. NaN means missing.
// Float64 deliberately preserves imported values and the original integration precision.
class Samples{
  constructor(){this.detected=[];this.reports=[];this.pages=[];this.length=0}
  push(x){
    const i=this.length++,n=i&2047;
    if(!n)this.pages.push(new Float64Array(2048*16));
    const p=this.pages[i>>>11],j=n*16;
    p[j]=x.t;p[j+1]=x.utc??NaN;p[j+2]=x.ms;p[j+3]=x.V;p[j+4]=x.A;p[j+5]=x.W;
    p[j+6]=x.cc1??NaN;p[j+7]=x.cc2??NaN;p[j+8]=x.dp??NaN;p[j+9]=x.dm??NaN;
    p[j+10]=x.tempRaw??NaN;p[j+11]=x.phonePower??NaN;p[j+12]=x.ed??NaN;
    p[j+13]=x.gap?-x.run:x.run;p[j+14]=x.mAh;p[j+15]=x.Wh;
    // Allocate only on 33-byte firmware. Reuse identical adjacent metadata.
    if(x.report){
      const a=this.reports[i>>>11]??=new Array(2048);
      a[n]=n&&a[n-1]===x.report?a[n-1]:x.report;
    }
    return i+1;
  }
  get bytes(){return this.pages.length*2048*128}
  t(i){return this.pages[i>>>11][(i&2047)*16]}
  segment(i){return this.pages[i>>>11][(i&2047)*16+13]}
  field(i,k){return this.pages[i>>>11][(i&2047)*16+k]}
  at(i,r={}){
    if(i<0)i+=this.length;
    if(i<0||i>=this.length)return undefined;
    const p=this.pages[i>>>11],j=(i&2047)*16;
    r.t=p[j];r.utc=present(p[j+1]);r.ms=p[j+2];r.V=p[j+3];r.A=p[j+4];r.W=p[j+5];
    r.cc1=present(p[j+6]);r.cc2=present(p[j+7]);r.dp=present(p[j+8]);r.dm=present(p[j+9]);
    r.tempRaw=present(p[j+10]);r.phonePower=present(p[j+11]);r.ed=present(p[j+12]);
    r.run=Math.abs(p[j+13]);r.gap=p[j+13]<0;r.mAh=p[j+14];r.Wh=p[j+15];
    r.pdHeld=!!this.heldPages?.[i>>>11]?.[i&2047];
    r.report=this.reports[i>>>11]?.[i&2047];
    return r;
  }
  *[Symbol.iterator](){for(let i=0;i<this.length;i++)yield this.at(i)}
}
function present(x){return x===x?x:null}
