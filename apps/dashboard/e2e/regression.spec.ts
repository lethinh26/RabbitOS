import {test,expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {readFile} from 'node:fs/promises';
import sharp from 'sharp';
const g='/g/100000000000000001',api='/api/v1/guilds/100000000000000001';

test('A-SEC-01 route guards, mobile navigation and real rank download',async({page},info)=>{
 await page.goto('/__fixture/login/member');
 await expect(page.getByRole('heading',{name:'Tổng quan',exact:true})).toBeVisible();
 const forbidden:string[]=[];
 page.on('request',r=>{if(r.url().includes(api+'/ai/providers'))forbidden.push(r.url());});
 await page.goto(g+'/AI/MODELS');
 await expect(page.getByRole('heading',{name:'Không có quyền truy cập'})).toBeVisible();
 expect(forbidden).toEqual([]);
 await page.goto(g+'/leveling');
 await expect(page.getByRole('progressbar')).toBeVisible();
 await page.getByLabel('Giao diện thẻ').selectOption('purple');
 const pending=page.waitForEvent('download');await page.getByRole('button',{name:'Tải thẻ PNG'}).click();const download=await pending;
 expect(download.suggestedFilename()).toBe('rabbit-rank-purple.png');
 expect((await readFile(await download.path())).subarray(0,8)).toEqual(Buffer.from([137,80,78,71,13,10,26,10]));
 await page.goto(g+'/overview');
 for(const [width,height] of [[1440,900],[1024,768],[390,844],[360,800]] as const){
  await page.setViewportSize({width,height});
  await expect(page.getByRole('heading',{name:'Tổng quan',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Rabbit — Synthetic test',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('overview-'+width+'.png'),fullPage:true});
 }
 const menu=page.getByRole('button',{name:'Mở menu'});
 await menu.click();const dialog=page.getByRole('dialog',{name:'Điều hướng máy chủ'});
 await expect(dialog).toBeVisible();await expect(dialog.getByRole('button',{name:'Đóng menu'})).toBeFocused();
 await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(menu).toBeFocused();
 const scan=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa']).analyze();
 expect(scan.violations.map(v=>({id:v.id,impact:v.impact}))).toEqual([]);
});

test('A-COIN-01 ambiguous response reuses the same idempotency key and no extra credit',async({page})=>{
 await page.goto('/__fixture/login/member');await page.goto(g+'/economy');
 const keys:string[]=[];let initial=true;
 await page.route('**'+api+'/economy/daily',async route=>{
  keys.push(route.request().headers()['idempotency-key']??'');
  if(initial){initial=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.abort('failed');}
  else await route.continue();
 });
 const claim=page.getByRole('button',{name:'Nhận thưởng hằng ngày'});
 await claim.click();await expect(page.getByRole('alert')).toContainText('Không thể tải dữ liệu');
 await claim.click();await expect(page.getByRole('status')).toContainText('Giao dịch đã được xác nhận');
 expect(keys).toHaveLength(2);expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);expect(keys[1]).toBe(keys[0]);
 await expect(page.locator('.balance-card h2')).toContainText('20');
});

test('A-SEC-06 server session revocation removes cached workspace on SSE heartbeat',async({page})=>{
 await page.goto('/__fixture/login/member');await page.goto(g+'/memory');
 await expect(page.getByRole('heading',{name:'Bộ nhớ của tôi'})).toBeVisible();
 const result=await page.evaluate(async()=>{const session=await fetch('/api/v1/auth/me');const {data}=await session.json();return (await fetch('/api/v1/auth/logout',{method:'POST',headers:{'x-csrf-token':data.csrfToken,'idempotency-key':crypto.randomUUID()}})).status;});
 expect(result).toBe(200);
 await expect(page.getByRole('link',{name:'Đăng nhập với Discord'})).toBeVisible({timeout:25000});
 await expect(page.getByRole('heading',{name:'Bộ nhớ của tôi'})).toHaveCount(0);
});

test('A-SEC-07 private evidence upload and authorized download; report version updates',async({page})=>{
 await page.goto('/__fixture/login/member');await page.goto(g+'/reports');
 await page.getByRole('button',{name:'Tạo báo cáo'}).click();
 await page.getByLabel('ID thành viên bị báo cáo').fill('200000000000000003');
 await page.getByLabel('Lý do').fill('Synthetic browser attachment');
 await page.getByLabel('ID kênh').fill('300000000000000001');
 await page.getByLabel('ID tin nhắn').fill('400000000000000001');
 await page.getByLabel('Revision nguồn').fill('1');
 await page.getByRole('button',{name:'Gửi báo cáo'}).click();
 await page.getByRole('button',{name:'Xem',exact:true}).first().click();
 const dialog=page.getByRole('dialog',{name:'Chi tiết báo cáo'});
 await expect(dialog.getByText('Chưa có ảnh đính kèm')).toBeVisible();
 const buffer=await sharp({create:{width:24,height:24,channels:3,background:'#ffffff'}}).png().toBuffer();
 await dialog.getByLabel('Thêm ảnh').setInputFiles({name:'synthetic.png',mimeType:'image/png',buffer});
 await dialog.getByRole('button',{name:'Tải lên'}).click();
 await expect(dialog.getByText('Đã lưu ảnh bằng chứng.')).toBeVisible();
 const pending=page.waitForEvent('download');await dialog.getByRole('button',{name:'Tải ảnh',exact:true}).click();const download=await pending;
 expect(download.suggestedFilename()).toMatch(/^rabbit-evidence-/);expect((await readFile(await download.path())).byteLength).toBeGreaterThan(0);
});

test('A-ENG-02 owner changes actual engagement configuration with version',async({page})=>{
 await page.goto('/__fixture/login/owner');await page.goto(g+'/events');
 const row=page.getByRole('row').filter({hasText:'Sự kiện'});
 await row.getByRole('button',{name:'Cấu hình',exact:true}).click();
 const dialog=page.getByRole('dialog',{name:'Cấu hình Sự kiện'});
 await dialog.getByLabel('ID kênh, phân cách bằng dấu phẩy').fill('300000000000000001');
 await expect(dialog.getByRole('checkbox',{name:'Kích hoạt'})).toBeEnabled();
 await dialog.getByRole('checkbox',{name:'Kích hoạt'}).check();
 await dialog.getByRole('button',{name:'Lưu cấu hình'}).click();
 await expect(dialog).toHaveCount(0);await expect(row).toContainText('Hoạt động');
});

test('A-LVL-01 rank preference persists and period leaderboards use real seasons',async({page})=>{
 await page.goto('/__fixture/login/member');await page.goto(g+'/leveling');
 await page.getByLabel('Giao diện thẻ').selectOption('blue');await page.getByLabel('Ưu tiên nhận thông báo lên cấp').uncheck();
 await page.getByRole('button',{name:'Lưu tùy chọn'}).click();await expect(page.getByText('Đã lưu tùy chọn thẻ.')).toBeVisible();
 await page.reload();await expect(page.getByLabel('Giao diện thẻ')).toHaveValue('blue');await expect(page.getByLabel('Ưu tiên nhận thông báo lên cấp')).not.toBeChecked();
 await page.getByLabel('Khoảng thời gian').selectOption('weekly');await expect(page.getByText('Xếp hạng theo XP kiếm được trong kỳ')).toBeVisible();
 await expect(page.getByRole('button',{name:'Tạo mùa giải'})).toHaveCount(0);
 await page.goto('/__fixture/login/owner');await page.goto(g+'/leveling');await page.getByRole('button',{name:'Tạo mùa giải'}).click();
 const dialog=page.getByRole('dialog',{name:'Tạo mùa giải'});await dialog.getByLabel('Tên mùa giải').fill('Synthetic season');
 const start=new Date(Date.now()+86400000).toISOString().slice(0,16),end=new Date(Date.now()+3*86400000).toISOString().slice(0,16);
 await dialog.getByLabel('Bắt đầu').fill(start);await dialog.getByLabel('Kết thúc').fill(end);await dialog.getByRole('button',{name:'Lưu mùa giải'}).click();
 await expect(dialog).toHaveCount(0);await expect(page.getByLabel('Khoảng thời gian')).toHaveValue('season');
 const season=page.getByRole('combobox',{name:'Mùa giải',exact:true});await expect(season.getByRole('option',{name:'Synthetic season'})).toHaveCount(1);
 await expect(season).toHaveValue(await season.getByRole('option',{name:'Synthetic season'}).getAttribute('value')??'missing');
});

test('A-SEC-02 owner permission grants are persisted after explicit review',async({page})=>{
 await page.goto('/__fixture/login/owner');await page.goto(g+'/settings');
 await expect(page.getByRole('heading',{name:'Phân quyền vai trò'})).toBeVisible();
 await page.getByRole('textbox',{name:'ID vai trò',exact:true}).fill('500000000000000003');await page.getByRole('combobox',{name:'Quyền',exact:true}).selectOption('members.read');
 await page.getByRole('button',{name:'Thêm vào bản nháp'}).click();await page.getByRole('button',{name:'Xem và lưu phân quyền'}).click();
 const dialog=page.getByRole('dialog',{name:'Xác nhận thay đổi phân quyền'});await expect(dialog.getByText('500000000000000003: members.read')).toBeVisible();
 await dialog.getByRole('button',{name:'Xác nhận lưu quyền'}).click();await expect(dialog).toHaveCount(0);await expect(page.getByText('Đã lưu phân quyền.')).toBeVisible();
 await page.reload();const row=page.getByRole('row').filter({hasText:'500000000000000003'});await expect(row).toContainText('members.read');
});
