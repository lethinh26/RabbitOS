import {describe,it,expect} from 'vitest';
import sharp from 'sharp';
import {renderRankCard,xpProgress} from './index.js';
describe('A-LEVEL-06 rank card renderer',()=>{
 it('renders bounded actual PNG, handles Vietnamese and escaped text',async()=>{const png=await renderRankCard({displayName:'Thỏ tiếng Việt <script>alert(1)</script> rất dài',level:5,xp:'499',threshold:'500'});const metadata=await sharp(png).metadata();expect(metadata.format).toBe('png');expect(metadata.width).toBe(960);expect(metadata.height).toBe(360);});
 it('uses current level threshold and exact bigint, clamps safely',()=>{expect(xpProgress(0n,100n)).toBe(0);expect(xpProgress(100n,100n)).toBe(1);expect(xpProgress(200n,100n)).toBe(1);expect(xpProgress(9007199254740993n,18014398509481986n)).toBe(.5);expect(()=>xpProgress(1n,0n)).toThrow();});
 it('rejects untrusted SVG input',async()=>{await expect(renderRankCard({displayName:'Rabbit',level:1,xp:'0',threshold:'100'},Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'))).rejects.toThrow('Unsupported avatar');});
});
