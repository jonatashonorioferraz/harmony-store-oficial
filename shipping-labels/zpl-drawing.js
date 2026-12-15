/* Local renderer for the ZPL commands used by Mercado Envios.
 * Font 0 uses bundled Roboto Condensed Bold (an approximation of Zebra's
 * proprietary font). No network, telemetry or user file persistence.
 * Command semantics: docs.zebra.com, ZPL Programming Guide.
 */
(function (root) {
  'use strict';
  const fail = message => { throw Error(message); };
  let fontReady;
  async function prepareFont() {
    if (root.ZplCanvasFactory) return; // Native canvas in local automated tests.
    if (!fontReady) fontReady = (async () => {
      if (!root.HarmonyZplFont) fail('A fonte local não foi encontrada. Extraia todos os arquivos do conversor.');
      const bytes = Uint8Array.from(atob(root.HarmonyZplFont), c => c.charCodeAt(0));
      const font = new FontFace('HarmonyZpl', bytes, { weight: '100 900' });
      await font.load();
      document.fonts.add(font);
    })();
    return fontReady;
  }
  function canvas(width, height) {
    if (root.ZplCanvasFactory) return root.ZplCanvasFactory(width, height);
    const c = document.createElement('canvas'); c.width = width; c.height = height; return c;
  }
  function number(value, fallback = 0, min = 0, max = 32000) {
    const n = value === '' || value === undefined ? fallback : Number(value);
    if (!Number.isInteger(n) || n < min || n > max) fail('Parâmetro numérico ZPL inválido.');
    return n;
  }
  function normal(value) {
    if (value && value !== 'N') fail('Este ZPL contém rotação ainda não suportada.');
  }
  function decodeText(value, indicator, encoding) {
    value = value.replace(/\r?\n/g, '');
    if (!indicator) return value;
    const bytes = [];
    for (let i = 0; i < value.length;) {
      if (value[i] === indicator && /^[\da-f]{2}$/i.test(value.slice(i + 1, i + 3))) {
        bytes.push(parseInt(value.slice(i + 1, i + 3), 16)); i += 3;
      } else {
        const char = String.fromCodePoint(value.codePointAt(i));
        bytes.push(...new TextEncoder().encode(char)); i += char.length;
      }
    }
    return new TextDecoder(encoding === 28 ? 'utf-8' : 'windows-1252', { fatal: true }).decode(new Uint8Array(bytes));
  }
  function wrapTextLines(ctx, text, field) {
    const block = field.block;
    if (!block) return [text.replace(/\\&/g, ' ')];
    if (!block.width) return [];
    const scale = field.font.width / field.font.height;
    const width = line => ctx.measureText(line).width * scale;
    const lines = [];
    for (const paragraph of text.split('\\&')) {
      let line = '';
      for (let word of paragraph.trim().split(/\s+/).filter(Boolean)) {
        if (line && width(line + ' ' + word) > block.width) { lines.push(line); line = ''; }
        // Break long words instead of clipping address/reference data.
        while (width(word) > block.width) {
          let take = 1;
          while (take < word.length && width(word.slice(0, take + 1) + '-') <= block.width) take++;
          lines.push(word.slice(0, take) + '-'); word = word.slice(take);
        }
        line += (line ? ' ' : '') + word;
      }
      lines.push(line);
    }
    return lines;
  }
  function textLines(ctx, text, field) {
    const caption = text.match(/^Complemento:\s*/i)?.[0];
    if (caption) {
      text = caption + Array.from(text.slice(caption.length)).slice(0, 250).join('');
      field.text = text;
    }
    let lines=wrapTextLines(ctx,text,field);
    if(!field.block||lines.length<=field.block.lines)return lines;
    // The bundled substitute can wrap a name/address earlier than Zebra font 0.
    // Fit only this text field, by at most 15% horizontally; never clip text,
    // change its height, move neighbouring fields or resize barcode modules.
    if(!text.includes('\\&')){
      const original=field.font,at=ratio=>wrapTextLines(ctx,text,{...field,font:{...original,width:original.width*ratio}});
      let low=.85,high=1,best=at(low);
      if(best.length<=field.block.lines){
        for(let i=0;i<12;i++){const mid=(low+high)/2,candidate=at(mid);if(candidate.length<=field.block.lines){low=mid;best=candidate;}else high=mid;}
        field.font={...original,width:original.width*low};return best;
      }
    }
    // Long free-form delivery notes may exceed the Zebra substitute font's
    // line count. Fit only multiline body text, uniformly and within a readable
    // floor. Keep the original field bounds, all words and barcode geometry.
    if(field.block.lines>=3 && field.block.align==='L' && !text.includes('\\&') && field.font.height>=24 && field.block.spacing>=-field.font.height*.1){
      const original=field.font;
      const at=ratio=>{
        const font={height:original.height*ratio,width:original.width*ratio};
        ctx.font='700 '+font.height+'px HarmonyZpl';
        return wrapTextLines(ctx,text,{...field,font});
      };
      let low=Math.max(.75,18/original.height),high=1,best=at(low);
      if(best.length<=field.block.lines){
        for(let i=0;i<12;i++){const mid=(low+high)/2,candidate=at(mid);if(candidate.length<=field.block.lines){low=mid;best=candidate;}else high=mid;}
        field.fittedBodyFont=original;
        field.font={...original,height:original.height*low,width:original.width*low};
        ctx.font='700 '+field.font.height+'px HarmonyZpl';
        return best;
      }
      if (caption) {
        field.fittedBodyFont = original;
        field.font = {...original, height: original.height * low, width: original.width * low};
        return best.slice(0, field.block.lines);
      }
      ctx.font='700 '+original.height+'px HarmonyZpl';
    }
    if (caption) return lines.slice(0, field.block.lines);
    fail('O texto excede o limite de linhas de um campo ZPL. A conversão foi interrompida para evitar sobreposição.');
  }
  async function render(block, graphics, decodeGraphic) {
    await prepareFont();
    const fields = [];
    const state = { homeX: 0, homeY: 0, encoding: 28, module: 2, barcodeHeight: 10, width: 0, height: 0, copies: 1 };
    let field = {}, defaultFont = { height: 30, width: 30 };
    // FD and FX are consumed as complete fields: their content is data, never commands.
    const commands = /\^(FD|FX)([\s\S]*?)\^FS|\^([A-Z0-9]{2})([^\^~]*)/g;
    let end = 0;
    for (const match of block.matchAll(commands)) {
      if (block.slice(end, match.index).trim()) fail('Trecho ZPL não reconhecido.');
      end = match.index + match[0].length;
      const cmd = match[1] || match[3], data = match[1] ? match[2] : match[4].trim(), p = data.split(',');
      if (cmd === 'FX') { field = {}; continue; }
      switch (cmd) {
        case 'MC': case 'MM': case 'MN': break; // Printer media/buffer settings, no drawing.
        case 'CI': state.encoding = number(p[0], 28); if (![0,27,28].includes(state.encoding)) fail('Codificação de texto ZPL não suportada.'); break;
        case 'LH': state.homeX = number(p[0]); state.homeY = number(p[1]); break;
        case 'PW': state.width = number(p[0], 800, 1, 4096); break;
        case 'LL': state.height = number(p[0], 1200, 1, 8192); break;
        case 'PO': normal(data); break;
        case 'LT': case 'LS': if (number(p[0],0,-32000) !== 0) fail('Deslocamento global ZPL não suportado.'); break;
        case 'PQ': state.copies = number(p[0], 1, 1, 1000); if(p.slice(1).some((v,i)=>v && v !== '0' && !(i===2 && v==='N'))) fail('Parâmetros de cópias ZPL não suportados.'); break;
        case 'CF': if(p[0]!=='0') fail('Somente a fonte ZPL 0 é suportada para textos.'); defaultFont = {height:number(p[1],30,1,400),width:number(p[2],number(p[1],30),1,400)}; break;
        case 'FO': field.x = number(p[0]) + state.homeX; field.y = number(p[1]) + state.homeY; if(p[2] && p[2]!=='0') fail('Justificação de origem ZPL não suportada.'); break;
        case 'A0': if(!['','N','B'].includes(p[0]))normal(p[0]); field.orientation=p[0]||'N'; field.font = {height:number(p[1],defaultFont.height,1,400),width:number(p[2],number(p[1],defaultFont.width),1,400)}; break;
        case 'FH': field.hex = data || '_'; if(field.hex.length!==1) fail('Indicador hexadecimal ZPL inválido.'); break;
        case 'FB': field.block = {width:number(p[0]),lines:number(p[1],1,1,9999),spacing:number(p[2],0,-9999,9999),align:p[3]||'L'}; if(!['L','C','R'].includes(field.block.align)||number(p[4])!==0) fail('Alinhamento de texto ZPL não suportado.'); break;
        case 'FR': field.reverse = true; break;
        case 'BY': state.module = number(p[0],2,1,10); state.barcodeHeight = number(p[2],10); break;
        case 'BC': {
          normal(p[0]);
          const interpretation=p[2]||'Y',mode=p[5]||'N';
          if(!['N','Y'].includes(interpretation)||(p[3]||'N')!=='N'||(p[4]||'N')!=='N'||!['N','A'].includes(mode)||p.slice(6).some(Boolean)) fail('Variação Code 128 não suportada.');
          // The numeric automatic payload can be printed verbatim. Other modes
          // need interpretation of invocation/FNC characters before printing.
          if(interpretation==='Y'&&mode!=='A') fail('Linha numérica Code 128 ainda não suportada neste modo.');
          field.barcode = {type:'code128',height:number(p[1],state.barcodeHeight,1,32000),module:state.module,mode,interpretation:interpretation==='Y'};
          break;
        }
        case 'BQ': normal(p[0]); if((p[1]||'2')!=='2') fail('Somente QR Code modelo 2 é suportado.'); field.barcode = {type:'qr',module:number(p[2],2,1,100)}; break;
        case 'GB': field.drawing = {type:'box',width:number(p[0]),height:number(p[1]),thickness:number(p[2],1,1),color:p[3]||'B'}; if(!['B','W'].includes(field.drawing.color)||number(p[4])!==0) fail('Caixa arredondada ZPL não suportada.'); break;
        case 'GF': { const g = data.match(/^A,(\d+),(\d+),(\d+),([\s\S]*)$/); if(!g) fail('Formato de gráfico ZPL não suportado.'); field.drawing = {type:'image',image:await decodeGraphic(g[2],g[3],g[4])}; break; }
        case 'XG': { const image = graphics.get(p[0].toUpperCase()); if(!image || (p[1]||'1')!=='1' || (p[2]||'1')!=='1') fail('Imagem ZPL ausente ou ampliação não suportada.'); field.drawing = {type:'image',image}; break; }
        case 'FD': field.text = decodeText(data, field.hex, state.encoding); // FD consumes its FS.
        case 'FS': if (field.drawing || field.text !== undefined) { fields.push({...field,x:field.x??state.homeX,y:field.y??state.homeY,font:field.font||defaultFont}); } field = {}; break;
        default: fail('Comando ZPL ainda não suportado: ^'+cmd+'. Nenhum PDF parcial foi gerado.');
      }
    }
    if(block.slice(end).trim() || field.drawing) fail('Campo ZPL incompleto.');
    if(!fields.length) fail('Nenhum campo imprimível foi encontrado.');
    // Mercado Envios omits PW/LL. Start with its nominal 100 x 150 mm layout
    // (8 dots/mm); extend content bounds when a long address needs more space.
    // Decorative full-bleed separators may extend past the page edge.
    const measure = canvas(1,1).getContext('2d');
    let width = state.width || 800, height = state.height || 1200;
    for (const f of fields) {
      if(f.orientation==='B'&&(f.barcode||f.drawing))fail('Rotação de texto combinada com gráfico ou código não suportada.');
      if(f.barcode) {
        if(f.reverse) fail('Código de barras invertido não suportado.');
        if(f.barcode.type==='code128') {
          f.bars = root.ZplCode128(f.text,f.barcode.mode);
          f.drawWidth = f.bars.reduce((a,b)=>a+b,0)*f.barcode.module; f.drawHeight=f.barcode.height;
          if(f.barcode.interpretation){
            measure.font='700 '+f.font.height+'px HarmonyZpl';measure.fontKerning='none';
            const textWidth=measure.measureText(f.text).width*f.font.width/f.font.height;
            const x=f.x+(f.drawWidth-textWidth)/2,gap=Math.max(2,f.barcode.module);
            if(x<0)fail('A linha numérica do código de barras ultrapassa a borda da etiqueta.');
            f.interpretation={x,y:f.y+f.barcode.height+gap+f.font.height*.75};
            f.drawWidth=Math.max(f.drawWidth,x-f.x+textWidth);
            f.drawHeight+=gap+f.font.height;
          }
        }
        else {
          const qrData=f.text.match(/^([LMQH])A,([\s\S]+)$/); if(!qrData) fail('Formato de dados QR Code não suportado.');
          root.qrcode.stringToBytes=root.qrcode.stringToBytesFuncs['UTF-8'];
          f.qr=root.qrcode(0,qrData[1]); f.qr.addData(qrData[2],'Byte'); f.qr.make();
          f.drawWidth=f.drawHeight=f.qr.getModuleCount()*f.barcode.module;
        }
      } else if (f.text !== undefined) {
        measure.font='700 '+f.font.height+'px HarmonyZpl'; measure.fontKerning='none';
        f.lines=textLines(measure,f.text,f);
        // The bundled substitute font can be slightly wider than Zebra's font.
        // Some exports use a huge FB line gap to keep an address field on one
        // line. Condense only a near-fitting field (at most 15%) when wrapping
        // would push its second line beyond the paper and shrink every barcode.
        // Preserve all text; keep ordinary line wrapping and spacing unchanged.
        if(f.orientation!=='B'&&f.block&&f.lines.length===2&&!f.text.includes('\\&')&&f.block.spacing>=f.font.height*10&&f.y+2*f.font.height+f.block.spacing>(state.height||1200)){
          const fullWidth=measure.measureText(f.text.replace(/\s+/g,' ').trim()).width*f.font.width/f.font.height;
          const ratio=f.block.width/fullWidth;
          if(ratio>=0.85&&ratio<1){f.font={...f.font,width:f.font.width*ratio};f.lines=[f.text.replace(/\s+/g,' ').trim()];}
        }
        f.lineWidths=f.lines.map(s=>measure.measureText(s).width*f.font.width/f.font.height);
        f.drawWidth=Math.max(0,...f.lineWidths);
        f.drawHeight=f.lines.length ? f.font.height+(f.lines.length-1)*(f.font.height+(f.block?.spacing||0)) : 0;
      } else if(f.drawing?.type==='image') { f.drawWidth=f.drawing.image.width; f.drawHeight=f.drawing.image.height; }
      else { f.drawWidth=f.drawing.width; f.drawHeight=Math.max(f.drawing.height,f.drawing.thickness); }
      if(f.orientation==='B'&&f.text!==undefined){
        // ^FO is the upper-left of the rotated field. ^FB width becomes
        // its vertical extent, including alignment space (Zebra ^FO/^FB).
        f.rotationExtent=f.block?.width??f.drawWidth;
        if(f.drawHeight<0)fail('Espaçamento do texto vertical inválido.');
        const right=f.x+f.drawHeight,bottom=f.y+f.rotationExtent;
        if(state.width&&right>state.width+1)fail('Há conteúdo fora da largura definida no ZPL.');
        if(state.height&&bottom>state.height+1)fail('Há conteúdo fora da altura definida no ZPL.');
        if(!state.width)width=Math.max(width,right+4);
        if(!state.height)height=Math.max(height,bottom+4);
      } else if(f.drawing?.type!=='box') {
        const right=f.x+(f.block?Math.max(f.drawWidth,f.block.width):f.drawWidth);
        // Blocks can extend beyond the paper while short left-aligned text fits.
        const effectiveRight=f.block?.align==='L'?f.x+f.drawWidth:right;
        if(state.width && effectiveRight>state.width+1) fail('Há conteúdo fora da largura definida no ZPL.');
        if(state.height && f.y+f.drawHeight>state.height+1) fail('Há conteúdo fora da altura definida no ZPL.');
        if(!state.width) width=Math.max(width,effectiveRight+4);
        if(!state.height) height=Math.max(height,f.y+f.drawHeight+4);
      }
    }
    width=Math.ceil(width/8)*8; height=Math.ceil(height);
    if(width>4096||height>8192||width*height>16*1024*1024) fail('Dimensões de etiqueta fora do limite.');
    const c=canvas(width,height),ctx=c.getContext('2d');
    ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);ctx.imageSmoothingEnabled=false;
    for(const f of fields) {
      // Some exports repeat the field caption at the exact same origin. Once
      // body text is fitted, painting that old caption again would overlap it.
      if(!f.barcode&&!f.drawing&&!f.block&&f.text?.endsWith(':')&&fields.some(body=>
        body.fittedBodyFont&&body.orientation===f.orientation&&body.x===f.x&&body.y===f.y&&body.reverse===f.reverse&&
        body.fittedBodyFont.height===f.font.height&&body.fittedBodyFont.width===f.font.width&&
        body.text.startsWith(f.text+' ')))continue;
      ctx.save();ctx.fillStyle=f.reverse?'#fff':'#000';
      if(f.reverse)ctx.globalCompositeOperation='difference';
      if(f.barcode?.type==='code128') {
        let x=f.x; f.bars.forEach((b,i)=>{if(i%2===0)ctx.fillRect(x,f.y,b*f.barcode.module,f.barcode.height);x+=b*f.barcode.module;});
        if(f.interpretation){
          ctx.font='700 '+f.font.height+'px HarmonyZpl';ctx.fontKerning='none';ctx.textBaseline='alphabetic';
          ctx.translate(f.interpretation.x,f.interpretation.y);ctx.scale(f.font.width/f.font.height,1);
          ctx.fillText(f.text,0,0);
        }
      } else if(f.barcode?.type==='qr') {
        const n=f.qr.getModuleCount(),s=f.barcode.module;
        for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(f.qr.isDark(y,x))ctx.fillRect(f.x+x*s,f.y+y*s,s,s);
      } else if(f.text!==undefined) {
        ctx.font='700 '+f.font.height+'px HarmonyZpl';ctx.fontKerning='none';ctx.textBaseline='alphabetic';
        const scale=f.font.width/f.font.height;
        const bottomUp=f.orientation==='B';
        if(bottomUp){ctx.translate(f.x,f.y+f.rotationExtent);ctx.rotate(-Math.PI/2);}
        f.lines.forEach((text,i)=>{
          let x=bottomUp?0:f.x;const lineWidth=f.lineWidths[i];
          if(f.block?.align==='C')x+=(f.block.width-lineWidth)/2;
          if(f.block?.align==='R')x+=f.block.width-lineWidth;
          const y=(bottomUp?0:f.y)+f.font.height*.75+i*(f.font.height+(f.block?.spacing||0));
          ctx.save();ctx.translate(x,y);ctx.scale(scale,1);ctx.fillText(text,0,0);ctx.restore();
        });
      } else if(f.drawing.type==='box') {
        const d=f.drawing,w=Math.max(d.width,d.thickness),h=Math.max(d.height,d.thickness),t=Math.min(d.thickness,Math.min(w,h)/2);
        if(d.color==='W')ctx.fillStyle='#fff';
        ctx.fillRect(f.x,f.y,w,t);ctx.fillRect(f.x,f.y+h-t,w,t);ctx.fillRect(f.x,f.y+t,t,h-2*t);ctx.fillRect(f.x+w-t,f.y+t,t,h-2*t);
      } else {
        const im=f.drawing.image;
        for(let y=0;y<im.height;y++)for(let x=0;x<im.width;x++)if(im.raw[y*im.stride+(x>>3)]&(128>>(x&7)))ctx.fillRect(f.x+x,f.y+y,1,1);
      }
      ctx.restore();
    }
    const rgba=ctx.getImageData(0,0,width,height).data,stride=width/8,raw=new Uint8Array(stride*height);
    for(let i=0;i<width*height;i++)if(rgba[i*4]<128)raw[i>>3]|=128>>(i&7);
    // Keep only compact one-bit output, no canvas or customer text after rendering.
    c.width=c.height=1;
    return {raw,width,height,stride,copies:state.copies,kind:'commands',defaultSize:!state.width&&!state.height?'100x150':undefined};
  }
  root.ZplDrawing={render,decodeText};
})(globalThis);
