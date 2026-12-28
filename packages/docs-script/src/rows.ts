/**
 * Run the hot row loop entirely in QuickJS. Send pages and batches across the
 * boundary, never one call for every cell. Only accessed values are returned
 * as preconditions. The host checks them in the same transaction as the write.
 */
export const rows = String.raw`
    let generation=0, write=0;
    // A streamed page may outlive a nested write. Keep only edit numbers,
    // never a cache of all rows from earlier pages.
    const writes = new Map(), pending = new Map();
    function changed(s) {
      s.write=++write;
      writes.set(s.id,write);
    }
    function stage() {
      if(!pending.size) return;
      send("doc","stage",[[...pending.values()]]);
      pending.clear();
    }
    function columnMap(columns) {
      const map=Object.create(null);
      for(const c of columns) map[c.key]=map[c.id]=c;
      return map;
    }
    const slot=new WeakMap();
    function state(row) {
      const s=slot.get(row);
      if(s.removed) throw Error("This row has been removed");
      if(s.generation!==generation || (writes.get(s.id)??0)>s.write) {
        stage();
        const fresh=send("doc","refresh",[s.id]);
        s.cells={...fresh.cells};s.columns=columnMap(fresh.columns);
        s.read=Object.create(null);s.generation=generation;s.write=write;
      }
      return s;
    }
    const unknown = (s,k)=>{invalid("Row "+s.id+": unknown or unselected column "+k+". Include it in columns or omit columns.");};
    function readCell(s,c) {
      if(c.unloaded && !Object.hasOwn(s.cells,c.key))unknown(s,c.key);
      const raw=Object.hasOwn(s.cells,c.key)?s.cells[c.key]:undefined;
      const v=raw==null ? (c.type==="checkbox"?false:undefined) : raw;
      if(!Object.hasOwn(s.read,c.id)) s.read[c.id]=v===undefined?null:v;
      if(v && typeof v==="object") lock(v);
      return v;
    }
    class Row {
      get id(){return slot.get(this).id}
      get cells(){
        const s=state(this),out=Object.create(null);
        for (const k of Object.keys(s.columns)) {
          const c=s.columns[k];
          if(k===c.key && (!c.unloaded || Object.hasOwn(s.cells,c.key)))out[k]=readCell(s,c);
        }
        return Object.freeze(out);
      }
      get(k) {
        const s=state(this),c=s.columns[k];
        return c?readCell(s,c):unknown(s,k);
      }
      set(k,v) {
        const s=state(this),patch=typeof k==="string"?{[k]:v}:k;
        if(!patch || typeof patch!=="object" || Array.isArray(patch)) invalid("Use row.set(name,value) or row.set({...})");
        let edit=pending.get(s.id);
        for(const key of Object.keys(patch)) {
          const c=s.columns[key];
          if(!c)unknown(s,key);
          let value=patch[key];
          if(["undefined","function","bigint","symbol"].includes(typeof value) || typeof value==="number" && !Number.isFinite(value))
            invalid("Row "+s.id+", column "+key+": invalid value. Check for an empty cell or write null to clear it.");
          if(value && typeof value==="object") value=JSON.parse(JSON.stringify(value,plain),convert);
          const before=(Object.hasOwn(s.cells,c.key)?s.cells[c.key]:undefined)??(c.type==="checkbox"?false:null);
          if((!c.unloaded || Object.hasOwn(s.cells,c.key)) && (before===value || c.type==="checkbox" && !before && value===null))continue;
          if(!edit) {
            edit=[s.id,Object.create(null),Object.create(null)];
            pending.set(s.id,edit);
          }
          if(!Object.hasOwn(edit[1],c.id) && Object.hasOwn(s.read,c.id)) edit[2][c.id]=s.read[c.id];
          edit[1][c.id]=value;
          s.cells[c.key]=value;
          changed(s);
        }
        if(pending.size>=250) stage();
        return this;
      }
      remove(){const s=state(this);stage();send("doc","deleteRow",[s.id]);s.removed=true;changed(s);}
      toJSON(){return this.id;}
    }
    Object.freeze(Row.prototype);
    function rowHandle(id,cells,columns,pageGeneration=-1,pageWrite=0) {
      const row=Object.freeze(Object.create(Row.prototype));
      slot.set(row,{id,cells,columns,read:Object.create(null),generation:pageGeneration,write:pageWrite});
      return row;
    }
    function selections() {
      const select=(where,options={})=>{
        function* scan(columns) {
          stage();
          generation++;
          let cursor;
          do {
            const page=send("doc","scan",[where,options,columns,cursor]);
            const map=columnMap(page.columns), pageGeneration=generation, pageWrite=write;
            for(const r of page.rows)yield rowHandle(r.id,r.cells,map,pageGeneration,pageWrite);
            stage();
            cursor=page.next;
          } while(cursor);
        }
        return Object.freeze({
          [Symbol.iterator]:()=>scan(),
          take(n) {
            if(!Number.isInteger(n)||n<0||n>1000) throw Error("take expects an integer from 0 to 1000.");
            const list=[];
            if(n) for(const r of scan()) { list.push(r); if (list.length===n) break; }
            return Object.freeze(list);
          },
          update(fn,opts={}) {
            for(const r of scan(opts.columns)) {
              const patch=fn(r);
              if(patch!==undefined && patch!==r) r.set(patch);
            }
          },
          set(patch){stage();generation++;return send("doc","patch",[where,options,patch]);},
          summarize(spec){stage();return send("doc","summarize",[where,options,spec]);}
        });
      };
      return Object.freeze(Object.assign(select,select({})));
    }
`;
