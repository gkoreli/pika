import { rows } from "./rows.ts";
/**
 * This source runs exclusively in the per-call QuickJS instance. Compile the
 * body as a separate strict function so it can't see the bridge or its cache.
 * The host still validates and budgets every request independently.
 */
export const guest = String.raw`
(function (rpc, source, input, today) {
  "use strict";
  const lineOf = stack => {
    const hit = /<input>:(\d+)/.exec(stack || "");
    return hit ? Math.max(1,Number(hit[1])-3) : 1;
  };
  try {
    const body = Function("doc","data","show","today",'"use strict";\n'+source);
    const constructors = [Function, (function*(){}).constructor, (async function(){}).constructor];
    for (const c of constructors) if (c) Object.defineProperty(c.prototype,"constructor",{value:undefined});
    for (const k of ["eval","Function","queueMicrotask"]) delete globalThis[k];
    delete Math.random;
    const visited = new Set();
    function lock(x) {
      if (!x || (typeof x!=="object" && typeof x!=="function") || visited.has(x)) return;
      visited.add(x);
      for (const key of Reflect.ownKeys(x)) {
        const desc=Object.getOwnPropertyDescriptor(x,key);
        lock(desc.value); lock(desc.get); lock(desc.set);
      }
      Object.freeze(x);
    }
    lock(Object.getPrototypeOf([][Symbol.iterator]()));
    lock(globalThis);
    let violation;
    function invalid(message) {
      const error=Error(message);
      violation??=error;
      throw error;
    }
    const handles = new Map();
    const methods = new Set(("get set remove find one inspect slide addSlide placeholder area addShape addText addImage addTable addChart grid row column align distribute connect moveAfter duplicate replaceText fit measure setCell setCellFill setTheme reply page addPage node edge addNode addGroup graph hint layout moveInto split insert addColumn addView importCsv").split(" "));
    function convert(key,x) {
      if (!x || typeof x!=="object") return x;
      if (x.$handle) return x.$type==="row"?rowHandle(x.$handle):handle(x.$handle,x.$type);
      if (x.$area) {
        const {x:left,y,w,h}=x;
        return Object.freeze(Object.defineProperty({x:left,y,w,h},"split",{value:(...args)=>send("doc","splitArea",[{x:left,y,w,h},...args])}));
      }
      return Object.freeze(x);
    }
    function plain(_k,v) {
      if (typeof v==="number" && !Number.isFinite(v)) invalid("Use a finite number.");
      if (typeof v==="function" || typeof v==="symbol" || typeof v==="bigint") invalid("Use plain JSON values.");
      return v;
    }
    function send(id,name,args) {
      const line = lineOf(new Error().stack);
      const s=JSON.stringify([id,name,args,line],name==="stage"?undefined:plain);
      if (s.length>4194304) invalid("Document arguments exceed 4 MiB.");
      const out=rpc(s);
      if (out==="") throw Error("Document edit refused");
      return name==="scan" ? JSON.parse(out) : JSON.parse(out,convert);
    }
    function handle(id,type) {
      if (handles.has(id)) return handles.get(id);
      const target=Object.create(null);
      const proxy=new Proxy(Object.seal(target),{
        get(_,key) {
          if(key==="id") return id;
          if(key==="toJSON") return ()=>id;
          if(typeof key!=="string") return undefined;
          if(key==="rows" && id==="doc" && type==="table") return selections();
          if(key==="importCSV" && id==="doc" && type==="table")return (...args)=>{stage();generation++;return send(id,"importCSV",args)};
          if((key==="slide" && id!=="doc") || (key==="layout" && type==="slide") || (key==="fit" && type==="image")) return send(id,"read",[key]);
          if(type==="slide" && ["grid","row","column"].includes(key))
            return (list,options={})=>{
              const cell=x=>typeof x==="string"?{text:x}:x;
              const items=Array.isArray(list)?list.map(x=>Array.isArray(x)?x.map(cell):cell(x)):list;
              return send(id,key,[items,options]);
            };
          if(id==="doc" && type==="table" && ["addColumn","addView","insert","importCsv"].includes(key))
            return (...args)=>{stage();generation++;return send(id,key,args)};
          if(methods.has(key)) return (...args)=>send(id,key,args);
          return send(id,"read",[key]);
        },
        set(_,key,value) {
          if(typeof key!=="string" || value===undefined) invalid("Assign a documented value. Use null to reset an optional field.");
          send(id,"set",[{[key]:value}]);
          return true;
        }
      });
      handles.set(id,proxy);
      return proxy;
    }
${rows}
    const doc=handle("doc",send("doc","kind",[]));
    const result=body(doc,JSON.parse(input),(...things)=>send("doc","show",things),today);
    if(violation)throw violation;
    const output=JSON.stringify(result===undefined?null:result,plain);
    // Accessors and toJSON can still change the draft or cause a refused edit.
    if(violation)throw violation;
    stage();
    if(output.length>4096) {
      let n=3600;
      while(JSON.stringify(output.slice(0,n)).length>4096)n=Math.floor(n*0.75);
      return JSON.stringify({preview:output.slice(0,n),omittedCharacters:output.length-n});
    }
    return output;
  } catch(e) {
    let message="Script failed",line=1;
    try { message=String(e).slice(0,700);line=lineOf(e&&e.stack); } catch {}
    return "!"+JSON.stringify([line,message]);
  }
})
`;
