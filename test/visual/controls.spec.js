"use strict";
const {test,expect} = require("@playwright/test");
const path = require("node:path");
const {fixture} = require("../helpers/controlled-clock-server");

async function runFixture(run, options = {}) {
  const cleanups=[];
  try { await run(await fixture({after:fn=>cleanups.push(fn)},"darwin",{liveClocks:true,...options})); }
  finally { for (const fn of cleanups.reverse()) await fn(); }
}
async function open(browser,server,id,viewport={width:1280,height:900},legacy=false,options={}) {
  const context=await browser.newContext({viewport,...options});
  await context.addInitScript(c=>{
    sessionStorage.setItem("boulderingTimerClientId",c.clientId);
    sessionStorage.setItem("fdvBrowserSecret",c.secret);
  },await server.credentials(id));
  const page=await context.newPage(), errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.goto(server.baseUrl+(legacy?`/legacy.html?clientId=${id}`:"/"),{waitUntil:"domcontentloaded"});
  if (!legacy) await page.waitForFunction(()=>!clockCalibrationPending);
  return {page,context,errors};
}

for (const preset of ["classic", "final"]) {
  for (const showList of [false, true]) {
    test(`paused ${preset} keeps the rotation arrows active with the start list ${showList ? "visible" : "hidden"}`, async ({ browser }) => {
      await runFixture(async server => {
        const oneShot = preset === "final";
        const settings = { rotationSeconds: 300, breakSeconds: oneShot ? 0 : 15,
          oneShot, finalRoundFormat: "new" };
        await server.action({ type: "primary", primaryClientId: "clock-test" });
        await server.action({ type: "settings", activePreset: preset,
          settings: { ...settings, rotationMinutes: 5 } });
        await server.action({ type: "startLists", startLists: [{
          headers: ["#", "Athlete"], routeCount: 4,
          rows: Array.from({ length: 16 }, (_, index) => [String(index + 1), `Athlete ${index + 1}`])
        }] });
        await server.start({ activePreset: preset, settings });
        await server.action({ type: "pause" });
        await server.action({ type: "seekCycle", cycle: 4 });
        const { page, context } = await open(browser, server, "clock-test");
        try {
          await server.action({ type: "startListDisplay", targetClientId: "clock-test", listIndex: 0, enabled: true });
          await server.action({ type: "startListEnabled", enabled: showList });
          const list = page.locator(".start-list-table");
          if (showList) await expect(list).toBeVisible();
          else await expect(list).toBeHidden();
          const input = page.locator("#cycleInput");
          const expectCycle = async cycle => {
            await expect.poll(async () => {
              const state = await server.state();
              return oneShot ? state.startListFinalCycle + 1 : state.elapsedBeforePause / 315 + 1;
            }).toBe(cycle);
            await page.waitForFunction(expected => displayedCycleNumber() === expected, cycle);
            await expect(input).toHaveValue(String(cycle));
          };
          await expectCycle(4);
          await expect(input).toBeEnabled();
          // Finish the startup layout before fixing the pointer at one screen position.
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(1100);
          const original = await input.elementHandle();
          const { width, height } = await input.boundingBox();
          const position = { x: width - 5, y: height / 4 };
          await input.hover({ position });
          await input.click({ position });
          await expectCycle(5);
          for (let cycle = 6; cycle <= 8; cycle += 1) {
            // Leave the cursor on the spinner between clicks, as on a real mouse.
            await page.mouse.down();
            await page.mouse.up();
            await expectCycle(cycle);
          }
          expect(await original.evaluate(element => element === document.getElementById("cycleInput"))).toBe(true);
          for (const [key, cycles] of [["ArrowUp", [9, 10]], ["ArrowDown", [9, 8, 7, 6, 5, 4]]]) {
            for (const cycle of cycles) {
              await page.keyboard.press(key);
              await expectCycle(cycle);
            }
          }
        } finally {
          await context.close();
        }
      });
    });
  }
}

for(const enabled of [true,false])test(`short rotations omit the leading zero only with lists and the startup setting ${enabled}`,async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    await server.action({type:"startLists",startLists:[{
      headers:["#","Athlete"],routeCount:4,rows:[["1","Athlete 1"],["2","Athlete 2"]]
    }]});
    const primary=await open(browser,server,"clock-test");
    const legacy=await open(browser,server,"zero-legacy",undefined,true);
    try{
      const assertLabels=async label=>{
        await expect(primary.page.locator("#time")).toHaveAttribute("aria-label",label);
        await expect(legacy.page.locator("#time")).toContainText(label);
      };
      expect((await server.state()).config.timerHideLeadingZeroWithLists).toBe(enabled);
      await assertLabels("05:00");
      for(const id of ["clock-test","zero-legacy"])
        await server.action({type:"startListDisplay",targetClientId:id,listIndex:0,enabled:true});
      await server.action({type:"startListEnabled",enabled:true});
      await expect(primary.page.locator(".start-list-table")).toBeVisible();
      await assertLabels(enabled?"5:00":"05:00");

      await server.action({type:"settings",activePreset:"classic",settings:{rotationMinutes:20,breakSeconds:15,oneShot:false}});
      await server.action({type:"seek",elapsed:601});
      await assertLabels("09:59");
      await server.action({type:"reset",activePreset:"classic",settings:{rotationSeconds:600,breakSeconds:15,oneShot:false}});
      await server.action({type:"seek",elapsed:1});
      await assertLabels("09:59");

      await server.action({type:"reset",activePreset:"classic",settings:{rotationSeconds:300,breakSeconds:15,oneShot:false}});
      await server.action({type:"seek",elapsed:299});
      await assertLabels(enabled?"0:01":"00:01");
      await server.action({type:"seek",elapsed:300});
      await assertLabels(enabled?"0:15":"00:15");
      await server.action({type:"startListEnabled",enabled:false});
      await assertLabels("00:15");
      expect([...primary.errors,...legacy.errors]).toEqual([]);
    }finally{await primary.context.close();await legacy.context.close();}
  },{liveClocks:false,startupParams:{timer_hide_leading_zero_with_lists:String(enabled)}});
});

test("Festival hours setting synchronizes Modern and Legacy and returns to seconds below an hour",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    await server.action({type:"settings",activePreset:"festival",
      settings:{rotationMinutes:120,breakSeconds:5400,oneShot:false}});
    const primary=await open(browser,server,"clock-test");
    const viewer=await open(browser,server,"hours-viewer");
    const legacy=await open(browser,server,"hours-legacy",undefined,true);
    try {
      const page=primary.page;
      await expect(page.locator("#festivalHoursRow")).toBeVisible();
      await expect(page.locator("#flashRow")).toBeHidden();
      await expect(page.locator("#time")).toHaveAttribute("aria-label","120:00");
      await page.locator("#festivalHoursToggle").check();
      for(const opened of [primary,viewer]) await expect(opened.page.locator("#time")).toHaveAttribute("aria-label","2ч00м");
      await expect(legacy.page.locator("#time")).toContainText("2ч00м");

      for(const [elapsed,label] of [[1800,"1ч30м"],[3600,"1ч00м"],[3601,"59:59"],[7200,"1ч30м"]]){
        await server.action({type:"seek",elapsed});
        for(const opened of [primary,viewer]) await expect(opened.page.locator("#time")).toHaveAttribute("aria-label",label);
        await expect(legacy.page.locator("#time")).toContainText(label);
        if(elapsed===7200){
          for(const opened of [primary,viewer]) await expect(opened.page.locator(".timer-column")).toHaveCSS("background-color","rgb(40, 99, 15)");
          await expect(legacy.page.locator("#timerPane")).toHaveCSS("background-color","rgb(40, 99, 15)");
        }
      }
      await page.evaluate(()=>{document.body.classList.remove("flash");flash();});
      await expect(page.locator("body")).not.toHaveClass(/\bflash\b/);
      await page.reload();
      await expect(page.locator("#festivalHoursToggle")).toBeChecked();
      await server.restart();
      expect((await server.state()).festivalHours).toBe(true);
      await server.action({type:"seek",elapsed:1800});
      await expect(page.locator("#time")).toHaveAttribute("aria-label","1ч30м");
      const box=await page.locator("#time").boundingBox();
      expect(box.width).toBeLessThan(1280);
      await page.screenshot({path:test.info().outputPath("festival-hours.png")});
      await page.locator("#festivalHoursToggle").uncheck();
      await expect(viewer.page.locator("#time")).toHaveAttribute("aria-label","90:00");
      await expect(legacy.page.locator("#time")).toContainText("90:00");
      await server.action({type:"settings",activePreset:"classic",
        settings:{rotationMinutes:90,breakSeconds:15,oneShot:false}});
      await server.action({type:"reset",activePreset:"classic",settings:{rotationSeconds:5400,breakSeconds:15,oneShot:false}});
      await expect(page.locator("#flashRow")).toBeVisible();
      await expect(page.locator("#festivalHoursRow")).toBeHidden();
      expect([...primary.errors,...viewer.errors,...legacy.errors]).toEqual([]);
    } finally {for(const opened of [primary,viewer,legacy])await opened.context.close();}
  }, { liveClocks: false });
});

test("standalone Festival retains hours and switches to seconds below an hour",async({browser})=>{
  const context=await browser.newContext();
  try {
    await context.route("**/*",route=>route.request().url()==="http://standalone.invalid/"
      ? route.fulfill({path:path.resolve(__dirname,"../../docs/standalone.html"),contentType:"text/html; charset=utf-8"}) : route.abort());
    const page=await context.newPage();
    await page.goto("http://standalone.invalid/");
    await page.waitForFunction(()=>standaloneMode);
    await page.evaluate(()=>setPreset("festival"));
    await page.locator("#festivalHoursToggle").check();
    await expect(page.locator("#time")).toHaveAttribute("aria-label","2ч00м");
    await page.reload();
    await expect(page.locator("#festivalHoursToggle")).toBeChecked();
    await expect(page.locator("#time")).toHaveAttribute("aria-label","2ч00м");
    await page.evaluate(()=>{state.elapsedBeforePause=3601;render();});
    await expect(page.locator("#time")).toHaveAttribute("aria-label","59:59");
  } finally {await context.close();}
});

test("CTRL exposes only four controls, supports hotkeys and revocation, and remains unavailable in Legacy",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const primary=await open(browser,server,"clock-test");
    const remote=await open(browser,server,"remote",{width:393,height:852});
    const legacy=await open(browser,server,"old-tv",undefined,true);
    try {
      const page=remote.page;
      await expect(primary.page.locator('[data-control-client="remote"]')).toHaveClass(/inactive/);
      await expect(page.locator(".compact-actions")).toBeHidden();
      await page.keyboard.press("z");
      expect((await server.state()).running).toBe(false);
      await primary.page.locator('[data-control-client="remote"]').click();
      await expect(page.locator("body")).toHaveClass(/limited-control/);
      await expect(page.locator(".controls")).toBeHidden();
      await expect(page.locator(".compact-actions button:visible")).toHaveCount(4);
      await expect(page.locator("#compactStart")).toBeEnabled();
      await expect(page.locator("#climbMinutes")).toBeDisabled();
      await expect(primary.page.locator('[data-control-client="remote"]')).toHaveClass(/good/);
      expect(await primary.page.locator('.browser-item').filter({has:primary.page.locator('[data-legacy-mode-client="old-tv"]')}).locator('.diag-chip').allTextContents()).toContain("CTRL");
      const legacyChip=primary.page.locator('.browser-item').filter({has:primary.page.locator('[data-legacy-mode-client="old-tv"]')}).locator('.diag-chip').filter({hasText:/^CTRL$/});
      await expect(legacyChip).toHaveClass(/neutral/);
      await page.screenshot({path:path.resolve(__dirname,"../../help-assets/limited-control.png")});
      await server.action({type:"language",language:"en"});
      await expect(page.locator("html")).toHaveAttribute("lang","en");
      await page.screenshot({path:path.resolve(__dirname,"../../help-assets/limited-control-en.png")});
      await server.action({type:"language",language:"ru"});
      await expect(page.locator("html")).toHaveAttribute("lang","ru");
      await page.keyboard.press("z");
      await expect.poll(async()=> (await server.state()).running).toBe(true);
      await page.waitForFunction(()=>state.running && elapsedSeconds()>0.1);
      await expect(page.locator("#compactPause")).toBeEnabled();
      await page.keyboard.press("Control+q");
      await expect.poll(async()=> (await server.state()).running).toBe(false);
      await page.locator("#compactStart").click();
      await expect.poll(async()=> (await server.state()).running).toBe(true);
      await page.keyboard.press("p");
      await expect.poll(async()=> (await server.state()).running).toBe(false);
      expect((await server.state()).elapsedBeforePause).toBe(0);
      await page.keyboard.press("Control+f");
      await expect(page.locator("body")).toHaveClass(/fullscreen/);
      await expect(page.locator(".compact-actions")).toBeHidden();
      await page.keyboard.press("Control+f");
      await expect(page.locator(".compact-actions")).toBeVisible();
      await page.route("**/api/action",async route=>{
        if (route.request().postDataJSON().type==="start") await server.action({type:"clientControl",targetClientId:"remote",enabled:false});
        await route.continue();
      });
      const denied=page.waitForResponse(response=>response.url().endsWith("/api/action")&&response.status()===403);
      await page.keyboard.press("z");
      await denied;
      await expect(page.locator("body")).not.toHaveClass(/limited-control/);
      await expect(page.locator(".compact-actions")).toBeHidden();
      expect(await page.evaluate(()=>state.running)).toBe(false,"revocation during a command must not start a local timer");
      await page.keyboard.press("z");
      expect((await server.state()).running).toBe(false);
      expect((await server.state()).primaryClientId).toBe("clock-test");
      expect([...primary.errors,...remote.errors,...legacy.errors]).toEqual([]);
    } finally {await primary.context.close();await remote.context.close();await legacy.context.close();}
  });
});

test("break mute is shared and retains the timer anchor and next-start target in real Web Audio",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    await server.start({settings:{rotationSeconds:60,breakSeconds:15,oneShot:false},elapsedBeforePause:68});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try {
      await page.evaluate(async()=>{await unlockAudio(false);await loadAudioBuffers();});
      await expect.poll(()=>page.evaluate(()=>scheduledAudioNodes.some(n=>n.kind==="warn"))).toBe(true);
      const before=await server.state();
      await page.locator("#muteBreakWarningsToggle").uncheck();
      await page.waitForFunction(()=>state.muteBreakWarnings);
      expect((await server.state()).timerClock.startedAt).toBe(before.timerClock.startedAt);
      const plan=await page.evaluate(()=>({anchor:state.serverStartedAt,
        warnings:scheduledAudioNodes.filter(n=>n.kind==="warn"&&!n.started&&n.start>audioContext.currentTime).length,
        startTarget:serverTimeForElapsed(75)}));
      expect(plan.warnings).toBe(0);
      expect(plan.startTarget).toBe(before.timerClock.startedAt+75000);
      await page.locator("#muteBreakWarningsToggle").check();
      await page.waitForFunction(()=>!state.muteBreakWarnings);
      await expect.poll(()=>page.evaluate(()=>scheduledAudioNodes.some(n=>n.kind==="warn"))).toBe(true);
      await page.screenshot({path:path.resolve(__dirname,"../../help-assets/break-warning-option.png")});
      await server.action({type:"language",language:"en"});
      await expect(page.locator("html")).toHaveAttribute("lang","en");
      await page.screenshot({path:path.resolve(__dirname,"../../help-assets/break-warning-option-en.png")});
      expect(errors).toEqual([]);
    } finally {await context.close();}
  });
});

for (const oneShot of [false,true]) test(`scheduled ${oneShot?"Final":"Classic"} start in a hidden tab plays one minute warning and keeps its calibrated anchor`,async({browser})=>{
  await runFixture(async server=>{
    server.frame(-7000);
    const future=new Date((await server.state()).now+67000);
    await server.start({activePreset:oneShot?"final":"classic",settings:{rotationSeconds:120,breakSeconds:oneShot?0:15,oneShot},
      startMode:"scheduled",startHours:future.getHours(),startMinutes:future.getMinutes()});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try {
      await page.evaluate(async()=>{
        await unlockAudio(false);await loadAudioBuffers();
        Object.defineProperty(document,"hidden",{configurable:true,get:()=>true});
        Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});
        document.dispatchEvent(new Event("visibilitychange"));
        rescheduleStandaloneSignals();
      });
      const initialStart=await server.state();
      const anchor=initialStart.timerClock.startedAt;
      await expect.poll(()=>page.evaluate(()=>Array.from(scheduledSignalKeys).some(k=>k.startsWith("pendingStart:minute:")))).toBe(true);
      await expect.poll(()=>page.evaluate(()=>Array.from(playedSignalKeys).filter(k=>k.startsWith("pendingStart:minute:")).length),{timeout:10000}).toBe(1);
      await page.evaluate(async()=>{await syncFromServer({forceApply:true,skipBurst:true});rescheduleStandaloneSignals();});
      expect(await page.evaluate(()=>Array.from(playedSignalKeys).filter(k=>k.startsWith("pendingStart:minute:")).length)).toBe(1);
      const after=await server.state();
      expect(after.startedAt).toBe(initialStart.startedAt);
      // A pending calendar start is projected into the process clock on contact;
      // independently sampled wall/monotonic reads can differ by microseconds.
      expect(Math.abs(after.timerClock.startedAt-anchor)).toBeLessThan(1);
      expect(await page.evaluate(()=>state.countdownOnly)).toBe(oneShot);
      expect(errors).toEqual([]);
    } finally {await context.close();}
  });
});

for (const android of [false,true]) test(`standalone ${android?"Android HTML":"single HTML"} preserves break mute across reload without network`,async({browser})=>{
  const fs=require("node:fs"),os=require("node:os");
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),"fdv-break-option-"));
  const file=path.join(directory,"timer.html"),root=path.resolve(__dirname,"../..");
  const built=require("node:child_process").spawnSync(process.execPath,[path.join(root,"scripts/build-standalone-html.js"),file,...(android?["--android"]:[])],{cwd:root,encoding:"utf8"});
  expect(built.status,built.stderr).toBe(0);
  const context=await browser.newContext({offline:true,viewport:{width:393,height:852}});
  try {
    const page=await context.newPage(),errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.goto(require("node:url").pathToFileURL(file).href,{waitUntil:"domcontentloaded"});
    await expect(page.locator("#muteBreakWarningsToggle")).toBeChecked();
    await expect(page.locator("#speakerKeepAwakeToggle")).toBeChecked();
    await page.locator("#speakerKeepAwakeToggle").uncheck();
    await page.locator("#muteBreakWarningsToggle").uncheck();
    await page.reload({waitUntil:"domcontentloaded"});
    await expect(page.locator("#muteBreakWarningsToggle")).not.toBeChecked();
    expect(await page.evaluate(()=>state.muteBreakWarnings)).toBe(true);
    await expect(page.locator("#speakerKeepAwakeToggle")).not.toBeChecked();
    expect(errors).toEqual([]);
  } finally {await context.close();fs.rmSync(directory,{recursive:true,force:true});}
});

test("limited controls retain read-only lists and fit portrait, desktop and old-TV viewports",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    await server.action({type:"startLists",startLists:[{headers:["#","ФИО"],rows:Array.from({length:30},(_,i)=>[String(i+1),"Участник соревнований "+(i+1)]),routeCount:4}]});
    await server.action({type:"startListEnabled",enabled:true});
    const {page,context,errors}=await open(browser,server,"remote");
    try {
      await server.action({type:"clientControl",targetClientId:"remote",enabled:true});
      await server.action({type:"startListDisplay",targetClientId:"remote",listIndex:0,enabled:true});
      await expect(page.locator(".start-list-table")).toBeVisible();
      for (const size of [{width:393,height:852},{width:1280,height:900},{width:962,height:541}]) {
        await page.setViewportSize(size);
        await expect.poll(()=>page.evaluate(()=>{
          const controls=document.querySelector(".compact-actions").getBoundingClientRect();
          const timer=document.querySelector(".timer-column").getBoundingClientRect();
          const list=document.querySelector(".start-list-panel").getBoundingClientRect();
          return controls.bottom<=innerHeight+1 && controls.top>=timer.bottom-1 && controls.top>=list.bottom-1
            && (innerWidth>560 || list.top>=timer.bottom-1);
        })).toBe(true);
        await expect(page.locator(".start-list-panel-controls")).toBeHidden();
        await expect(page.locator(".progress")).toBeHidden();
        await expect(page.locator("#compactStart")).toBeVisible();
      }
      await server.action({type:"startListDisplay",targetClientId:"remote",listIndex:0,enabled:false});
      await expect(page.locator(".start-list-panel")).toBeHidden();
      await expect(page.locator("#compactStart")).toBeVisible();
      expect(errors).toEqual([]);
    } finally {await context.close();}
  });
});

test("speaker keep-awake uses a separate quiet node and yields to work without resetting its schedule",async({browser})=>{
 await runFixture(async server=>{
  await server.action({type:"primary",primaryClientId:"clock-test"});
  const {page,context,errors}=await open(browser,server,"clock-test");
  try{
   await page.evaluate(async()=>{revealControlsIfAllowed();await unlockAudio(false);await loadAudioBuffers();});
   await expect(page.locator("#speakerKeepAwakeToggle")).toBeChecked();
   await expect(page.locator("#instancesSoundLabel")).toHaveText("Звук: остальные");
   await expect(page.locator("#instancesSoundLabel")).toHaveAttribute("title","Звук в других браузерах");
   await expect(page.locator("#speakerKeepAwakeRow")).toHaveAttribute("title",/BT-колонке.*params.txt/);
   const result=await page.evaluate(()=>{
    const anchor=state.serverStartedAt,generation=audioScheduleGeneration;
    speakerKeepAwakePlanner.tick(serverNow(),false);
    speakerKeepAwakePlanner.tick(serverNow()-181000,true);
    tickSpeakerKeepAwake();const quiet=speakerKeepAwakeNode;
    playBuffer("start",1,true,"audit:work");
    return {hadQuiet:Boolean(quiet),quietStopped:speakerKeepAwakeNode===null,
     sameClock:anchor===state.serverStartedAt,sameGeneration:generation===audioScheduleGeneration,
     work:scheduledAudioNodes.some(n=>n.signalKey==="audit:work")};
   });
   expect(result).toEqual({hadQuiet:true,quietStopped:true,sameClock:true,sameGeneration:true,work:true});
   await page.locator("#speakerKeepAwakeToggle").uncheck();
   await page.waitForFunction(()=>state.speakerKeepAwake===false);
   await page.reload({waitUntil:"domcontentloaded"});
   await expect(page.locator("#speakerKeepAwakeToggle")).not.toBeChecked();
   await page.waitForFunction(()=>!clockCalibrationPending && isPrimaryClient);
   await page.evaluate(()=>revealControlsIfAllowed());
   await page.locator("#speakerKeepAwakeToggle").click();
   await page.waitForFunction(()=>state.speakerKeepAwake===true);
   await expect(page.locator("#speakerKeepAwakeToggle")).toBeChecked();
   for(const language of ["ru","en"]){
    await server.action({type:"language",language});
    await page.waitForFunction(lang=>document.documentElement.lang===lang,language);
    await page.locator(".section-options").screenshot({path:path.resolve(__dirname,`../../help-assets/speaker-keep-awake-${language}.png`)});
   }
   expect(errors).toEqual([]);
  }finally{await context.close();}
 });
});

test("sound row aligns without a primary and uses two equal columns with a primary",async({browser})=>{
 await runFixture(async server=>{
  const {page,context,errors}=await open(browser,server,"clock-test");
  try{
   await page.evaluate(()=>revealControlsIfAllowed());
   const setPanelWidth=async width=>page.locator(".section-options").evaluate((el,w)=>{
    el.style.width=w+"px";
    const css=getComputedStyle(el.closest(".controls"));
    document.querySelector(".app").style.gridTemplateColumns=(w+parseFloat(css.paddingLeft)+parseFloat(css.paddingRight)+1)+"px minmax(0,1fr)";
   },width);
   for(const lang of ["ru","en"]){
    await server.action({type:"language",language:lang});
    await expect(page.locator("html")).toHaveAttribute("lang",lang);
    for(const width of [240,280,300,340,400]){
     await setPanelWidth(width);
     const gap=await page.evaluate(()=>{
      const a=document.getElementById("soundToggle").getBoundingClientRect(),b=document.getElementById("primaryToggle").getBoundingClientRect();
      return {a:a.x+a.width/2,b:b.x+b.width/2};
     });
     expect(Math.abs(gap.a-gap.b)).toBeLessThan(.5);
    }
   }
   await server.action({type:"primary",primaryClientId:"clock-test"});
   await page.waitForFunction(()=>isPrimaryClient);
   for(const lang of ["ru","en"]){
    await server.action({type:"language",language:lang});
    const full=lang==="ru"?"Звук в основном браузере":"Sound in primary browser";
    await expect(page.locator(".main-sound-option")).toHaveAttribute("title",full);
    await expect(page.locator("#soundToggle")).toHaveAttribute("aria-label",full);
    await expect(page.locator("#soundLabel")).toHaveText(lang==="ru"?"Звук: основной":"Sound: primary");
    await expect(page.locator("#instancesSoundLabel")).toHaveText(lang==="ru"?"Звук: остальные":"Sound: others");
    for(const width of [240,280,300,340,400]){
     await setPanelWidth(width);
     const geometry=await page.evaluate(()=>{
      const label=document.getElementById("soundLabel"),input=document.getElementById("soundToggle"),row=document.querySelector(".sound-options-row");
      const a=label.getBoundingClientRect(),b=input.getBoundingClientRect(),c=row.getBoundingClientRect(),other=document.getElementById("instancesSoundToggle").getBoundingClientRect();
      const flash=document.getElementById("flashToggle").getBoundingClientRect(),breakSound=document.getElementById("muteBreakWarningsToggle").getBoundingClientRect();
      const ownCell=label.closest("label").getBoundingClientRect(),otherCell=document.querySelector(".other-sound-option").getBoundingClientRect();
      return {gap:b.left-a.right,labelHeight:a.height,right:other.right,rowRight:c.right,cellWidthDifference:Math.abs(ownCell.width-otherCell.width),leftColumn:Math.abs(b.right-flash.right),rightColumn:Math.abs(other.right-breakSound.right)};
     });
     expect(geometry.gap).toBeGreaterThanOrEqual(7.5);
     expect(geometry.cellWidthDifference).toBeLessThan(.5);
     expect(geometry.leftColumn).toBeLessThan(.5);
     expect(geometry.rightColumn).toBeLessThan(.5);
     expect(geometry.labelHeight).toBeLessThan(33);
     expect(geometry.right).toBeLessThanOrEqual(geometry.rowRight+.5);
     if(lang==="ru")await page.locator(".section-options").screenshot({path:path.resolve(__dirname,`../../help-assets/sound-row-${width}.png`)});
    }
   }
   expect(errors).toEqual([]);
  }finally{await context.close();}
 });
});

test("independent sound captions stay compact and aligned at desktop and mobile sizes",async({browser})=>{
 await runFixture(async server=>{
  await server.action({type:"primary",primaryClientId:"clock-test"});
  const {page,context,errors}=await open(browser,server,"clock-test");
  try{
   await page.evaluate(()=>revealControlsIfAllowed());
   for(const lang of ["ru","en"]){
    await server.action({type:"language",language:lang});
    await expect(page.locator("html")).toHaveAttribute("lang",lang);
    for(const [width,height]of [[1920,1080],[1600,900],[1280,900],[1024,900],[1920,800],[1920,680],[393,852],[320,852]]){
     await page.setViewportSize({width,height});
     const geometry=await page.evaluate(()=>{
      const label=document.getElementById("soundLabel").getBoundingClientRect(),own=document.getElementById("soundToggle").getBoundingClientRect(),other=document.getElementById("instancesSoundToggle").getBoundingClientRect(),row=document.querySelector(".sound-options-row").getBoundingClientRect(),flash=document.getElementById("flashToggle").getBoundingClientRect(),breakSound=document.getElementById("muteBreakWarningsToggle").getBoundingClientRect();
      return {gap:own.left-label.right,labelHeight:label.height,right:other.right,rowRight:row.right,rowHeight:row.height,leftColumn:Math.abs(own.right-flash.right),rightColumn:Math.abs(other.right-breakSound.right),viewportOverflow:document.documentElement.scrollWidth>innerWidth};
     });
     expect(geometry.leftColumn,JSON.stringify({width,height,lang,geometry})).toBeLessThan(.5);
     expect(geometry.rightColumn).toBeLessThan(.5);
     expect(geometry.gap).toBeGreaterThanOrEqual(7.5);
     expect(geometry.labelHeight).toBeLessThan(33);
     expect(geometry.rowHeight).toBeLessThanOrEqual(33);
     expect(geometry.viewportOverflow).toBe(false);
     expect(geometry.right).toBeLessThanOrEqual(geometry.rowRight+.5);
     if(width===1920 && height===1080)await page.locator(".section-options").screenshot({path:path.resolve(__dirname,`../../help-assets/sound-row-wide-${lang}.png`)});
    }
   }
   expect(errors).toEqual([]);
  }finally{await context.close();}
 });
});

test("positive break-sound checkbox defaults on and aligns with the other checkbox columns in both languages",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try {
      await expect(page.locator("#muteBreakWarningsToggle")).toBeChecked();
      for (const language of ["ru","en"]) {
        await server.action({type:"language",language});
        await expect(page.locator("#muteBreakWarningsLabel")).toHaveText(language==="ru"?"Звук в перерыве":"Break sound");
        for (const width of [320,393,1024,1280]) {
          await page.setViewportSize({width,height:900});
          const columns=await page.evaluate(()=>["instancesSoundToggle","flashToggle","muteBreakWarningsToggle","speakerKeepAwakeToggle","instancesFullscreenToggle"].map(id=>{
            const r=document.getElementById(id).getBoundingClientRect();
            return {center:r.left+r.width/2,width:r.width};
          }));
          expect(Math.abs(columns[0].center-columns[2].center),JSON.stringify({width,language,columns})).toBeLessThan(0.5);
          expect(columns[1].width).toBe(columns[0].width);
          expect(columns[2].width).toBe(columns[0].width);
          expect(Math.abs(columns[3].center-columns[0].center)).toBeLessThan(.5);
          expect(Math.abs(columns[4].center-columns[0].center)).toBeLessThan(.5);
        }
      }
      await page.locator("#muteBreakWarningsToggle").uncheck();
      await page.waitForFunction(()=>state.muteBreakWarnings);
      expect((await server.state()).muteBreakWarnings).toBe(true);
      await page.reload({waitUntil:"domcontentloaded"});
      await expect(page.locator("#muteBreakWarningsToggle")).not.toBeChecked();
      await page.waitForFunction(()=>!clockCalibrationPending && isPrimaryClient);
      await page.locator("#muteBreakWarningsToggle").click();
      await page.waitForFunction(()=>!state.muteBreakWarnings);
      await expect(page.locator("#muteBreakWarningsToggle")).toBeChecked();
      expect(errors).toEqual([]);
    } finally {await context.close();}
  });
});

for (const withLists of [false,true]) test(`limited controls fit folding-phone visible viewport with browser bars ${withLists?"and lists":"without lists"}`,async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    if (withLists) {
      await server.action({type:"startLists",startLists:[{headers:["#","ФИО"],rows:Array.from({length:30},(_,i)=>[String(i+1),"Участник "+(i+1)]),routeCount:4}]});
      await server.action({type:"startListEnabled",enabled:true});
    }
    const {page,context,errors}=await open(browser,server,"remote",{width:816,height:530},false,{isMobile:true,hasTouch:true,deviceScaleFactor:2});
    try {
      await server.action({type:"clientControl",targetClientId:"remote",enabled:true});
      if (withLists) await server.action({type:"startListDisplay",targetClientId:"remote",listIndex:0,enabled:true});
      await expect(page.locator(".compact-actions")).toBeVisible();
      // Model the mobile large viewport extending behind 120px of browser bars,
      // while dvh follows the visible viewport. Reserve a 24px gesture inset.
      await page.evaluate(()=>{
        const stylesheet=document.querySelector("style");
        stylesheet.textContent=stylesheet.textContent.replaceAll("100vh","calc(100dvh + 120px)")
          .replaceAll("env(safe-area-inset-bottom)","24px");
      });
      for (const size of [{width:816,height:530},{width:924,height:636},{width:720,height:850},
        {width:344,height:670},{width:360,height:720},{width:816,height:650},{width:816,height:530}]) {
        await page.setViewportSize(size);
        await expect.poll(()=>page.evaluate(()=>{
          const height=visualViewport?.height||innerHeight;
          const app=document.querySelector(".app").getBoundingClientRect();
          const time=document.querySelector("#time").getBoundingClientRect();
          const actions=document.querySelector(".compact-actions").getBoundingClientRect();
          const buttons=[...document.querySelectorAll(".compact-actions button")].map(b=>b.getBoundingClientRect());
          return Math.abs(app.top)<1 && app.height<=height+1 && buttons.every(b=>b.top>=0&&b.bottom<=height-24+1&&b.height>=40)
            && time.left>=-1 && time.right<=innerWidth+1 && time.bottom<=actions.top+1
            && document.documentElement.scrollHeight<=height+1;
        })).toBe(true);
        const time=await page.locator("#time").boundingBox();
        const buttons=await page.locator(".compact-actions").boundingBox();
        expect(time.y+time.height).toBeLessThanOrEqual(buttons.y+1);
        if (!withLists && size.width===924) await page.screenshot({path:path.resolve(__dirname,"../../help-assets/limited-control-fold.png")});
        if (!withLists && size.width===344) await page.screenshot({path:path.resolve(__dirname,"../../help-assets/limited-control-cover.png")});
      }
      expect(errors).toEqual([]);
    } finally {await context.close();}
  });
});

test("launcher PIN gates controls, stays out of screen mode, and requires current PIN after rotation and reload",async({browser})=>{
  const cleanup=[],token="a".repeat(64);
  const server=await fixture({after:fn=>cleanup.push(fn)},"darwin",{liveClocks:true,launcherToken:token});
  let opened;
  async function rotate(pin){
    const response=await fetch(server.baseUrl+"/api/launcher/pin",{method:"POST",headers:{"content-type":"application/json","x-fdv-launcher-token":token},body:JSON.stringify({pin})});
    expect(response.status).toBe(200);
  }
  try{
    await rotate("1234");
    opened=await open(browser,server,"clock-test");
    const page=opened.page;
    const gate=page.locator("#controlPinGate");
    await expect(gate).toBeVisible();
    expect((await server.state()).primaryClientId).toBe(null);
    await page.locator("#controlPinScreen").click({timeout:4000});
    await expect(gate).toBeHidden();
    await page.waitForFunction(()=>!!document.fullscreenElement);
    await expect(page.locator(".controls")).toBeHidden();
    await page.evaluate(()=>exitScreenMode());
    await expect(gate).toBeVisible();
    await page.locator("#controlPinValue").fill("0000");
    await page.locator('#controlPinForm button[type="submit"]').click({timeout:4000});
    await expect(page.locator("#controlPinMessage")).toHaveText("Неверный PIN");
    await page.locator("#controlPinValue").fill("1234");
    await page.locator('#controlPinForm button[type="submit"]').click({timeout:4000});
    await expect(gate).toBeHidden();
    await page.locator("#primaryToggle").check();
    await expect.poll(async()=>(await server.state()).primaryClientId).toBe("clock-test");
    await server.start();
    const anchor=(await server.state()).timerClock.startedAt;
    await page.evaluate(()=>toggleFullscreen());
    await rotate("5678");
    await page.waitForFunction(()=>state.primaryPinRequired);
    await expect(gate).toBeHidden();
    await page.evaluate(()=>exitScreenMode());
    await expect(gate).toBeVisible();
    expect((await server.state()).timerClock.startedAt).toBe(anchor);
    await page.reload({waitUntil:"domcontentloaded"});
    await expect(gate).toBeVisible();
    await page.locator("#controlPinValue").fill("5678");
    await page.locator('#controlPinForm button[type="submit"]').click({timeout:4000});
    await expect(gate).toBeHidden();
    expect((await server.state()).timerClock.startedAt).toBe(anchor);
    expect(opened.errors).toEqual([]);
  }finally{
    if(opened)await opened.context.close().catch(()=>{});
    for(const fn of cleanup.reverse())await fn();
  }
});


test("primary handover refreshes AUDIO cards while retaining an open offset draft",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const first=await open(browser,server,"clock-test");
    const second=await open(browser,server,"audio-handover");
    try {
      const page=first.page;
      await page.waitForFunction(()=>lastKnownClients.some(client=>client.id==="audio-handover"));
      await page.locator('[data-audio-client="clock-test"]').click();
      await page.locator('[data-audio-offset-slider]').evaluate(slider=>{
        slider.value="125";slider.dispatchEvent(new Event("input",{bubbles:true}));
      });
      const source=page.locator('.browser-item').filter({has:page.locator('[data-delivery-client="clock-test"]')});
      const target=page.locator('.browser-item').filter({has:page.locator('[data-delivery-client="audio-handover"]')});
      const targetAudio=target.locator('.diag-chip').filter({hasText:/^AUDIO$/});
      await expect(targetAudio).toHaveClass(/neutral/);
      await expect(targetAudio).toHaveAttribute("title",/основной браузер/);
      await server.action({type:"primary",primaryClientId:"audio-handover"});
      await expect(second.page.locator('#primaryToggle')).toBeChecked();
      await expect(target).toHaveClass(/primary-browser/);
      await expect(source).not.toHaveClass(/primary-browser/);
      await expect(targetAudio).toHaveAttribute("data-audio-client","audio-handover");
      await expect(targetAudio).not.toHaveClass(/neutral/);
      await expect(targetAudio).not.toHaveAttribute("title",/основной браузер/);
      await expect(page.locator('[data-audio-offset-slider="clock-test"]')).toHaveValue("125");
      await expect.poll(()=>second.page.evaluate(()=>browserSoundRequested() && canPlaySound())).toBe(true);
      await server.action({type:"primary",primaryClientId:"clock-test"});
      await expect(source).toHaveClass(/primary-browser/);
      await expect(target).not.toHaveClass(/primary-browser/);
      await expect(targetAudio).toHaveClass(/neutral/);
      await expect(targetAudio).not.toHaveAttribute("data-audio-client");
      await expect(page.locator('[data-audio-offset-slider="clock-test"]')).toHaveValue("125");
      expect([...first.errors,...second.errors]).toEqual([]);
    } finally {await first.context.close();await second.context.close();}
  });
});


async function prepareAudioTestProbe(page) {
  await page.evaluate(async()=>{
    await unlockAudio(false);await loadAudioBuffers();
    window.audioTestProbe=[];
    const start=AudioBufferSourceNode.prototype.start,stop=AudioBufferSourceNode.prototype.stop;
    AudioBufferSourceNode.prototype.start=function(...args){
      if(this.buffer?.duration>.05){
        const record={start:args[0],duration:this.buffer.duration,cancelled:false};
        this.testProbe=record;audioTestProbe.push(record);
        this.addEventListener("ended",()=>{record.endedAt=this.context.currentTime;});
      }
      return start.apply(this,args);
    };
    AudioBufferSourceNode.prototype.stop=function(...args){
      if(this.testProbe&&args[0]===0)this.testProbe.cancelled=true;
      return stop.apply(this,args);
    };
  });
  await page.locator('[data-audio-client="clock-test"]').click();
}

for(const order of ["event-first","response-first"])test("audio test survives its HTTP response and repeated stopped state: "+order,async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try {
      await prepareAudioTestProbe(page);
      if(order==="event-first")await page.route("**/api/action",async route=>{
        const response=await route.fetch();
        if(route.request().postDataJSON().type==="audioTest")await page.waitForFunction(()=>audioTestProbe.length===1);
        await route.fulfill({response});
      });
      else await page.evaluate(()=>{
        const apply=FDVApplyDeliveryEvent;
        window.FDVApplyDeliveryEvent=(name,command)=>{
          if(name==="audio-test")setTimeout(()=>apply(name,command),500);
          else apply(name,command);
        };
      });
      const response=page.waitForResponse(r=>r.url().endsWith("/api/action")&&r.request().postDataJSON()?.type==="audioTest");
      await page.locator('[data-audio-test-kind="start"]').click();await response;
      await page.waitForFunction(()=>audioTestProbe.length===1);
      await page.evaluate(async()=>{await syncFromServer({forceApply:true});await syncFromServer({forceApply:true});});
      expect(await page.evaluate(()=>scheduledAudioNodes.length)).toBe(0);
      await expect.poll(()=>page.evaluate(()=>audioTestProbe[0].endedAt||0)).toBeGreaterThan(0);
      const record=await page.evaluate(()=>audioTestProbe[0]);
      expect(record.cancelled).toBe(false);
      expect(record.endedAt).toBeGreaterThanOrEqual(record.start+record.duration-.04);
      expect(await page.evaluate(()=>diagnosticAudioScope.nodes.length)).toBe(0);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});

for (const preset of ["classic", "final"]) {
  test(`browser audio test survives clock updates while waiting for scheduled ${preset} start`, async ({ browser }) => {
    await runFixture(async server => {
      await server.action({ type: "primary", primaryClientId: "clock-test" });
      const { page, context, errors } = await open(browser, server, "clock-test");
      try {
        const future = new Date((await server.state()).now + 10 * 60 * 1000);
        await server.start({
          activePreset: preset, startMode: "scheduled",
          startHours: String(future.getHours()), startMinutes: String(future.getMinutes()),
          settings: { rotationSeconds: 60, breakSeconds: 0, oneShot: preset === "final", finalRoundFormat: "new" }
        });
        await page.waitForFunction(() => isBeforeScheduledStart() && canPlaySound());
        await prepareAudioTestProbe(page);

        // Hold the reply until the SSE event has queued the test. The reply
        // then sees the same scheduled start through a new clock sample.
        await page.route("**/api/action", async route => {
          const response = await route.fetch();
          if (route.request().postDataJSON().type === "audioTest") {
            await page.waitForFunction(() => audioTestProbe.length === 1);
          }
          await route.fulfill({ response });
        });

        await page.locator('[data-audio-test-kind="start"]').click();
        await page.waitForFunction(() => audioTestProbe.length === 1);
        const before = await page.evaluate(() => ({
          monotonic: state.serverStartedAt, wall: state.serverStartedAtWall, run: state.audioRunId
        }));
        await page.evaluate(async () => {
          for (let i = 0; i < 5; i++) {
            await syncFromServer({ forceApply: true });
          }
        });
        const after = await page.evaluate(() => ({
          monotonic: state.serverStartedAt, wall: state.serverStartedAtWall, run: state.audioRunId
        }));
        expect(after.monotonic).not.toBe(before.monotonic);
        expect({ wall: after.wall, run: after.run }).toEqual({ wall: before.wall, run: before.run });
        await expect.poll(() => page.evaluate(() => audioTestProbe[0].endedAt || 0)).toBeGreaterThan(0);
        const record = await page.evaluate(() => audioTestProbe[0]);
        expect(record.cancelled).toBe(false);
        expect(record.endedAt).toBeGreaterThanOrEqual(record.start + record.duration - .04);
        expect(await page.evaluate(() => isBeforeScheduledStart())).toBe(true);

        // Cancelling the scheduled start itself still invalidates a preview.
        await page.unroute("**/api/action");
        await page.locator('[data-audio-test-kind="start"]').click();
        await page.waitForFunction(() => audioTestProbe.length === 2);
        await server.action({ type: "stopCountdown" });
        await page.waitForFunction(() => !state.running && audioTestProbe[1].cancelled);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }, { integerWallClock: true });
  });
}

test("successive accepted audio tests retain every cue including all five warnings",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      for(const kind of ["start","end","minute","warn"]){
        await page.locator('[data-audio-test-kind="'+kind+'"]').click();
        await page.waitForTimeout(1100);
      }
      await expect.poll(()=>page.evaluate(()=>audioTestProbe.filter(n=>n.endedAt!==undefined).length),{timeout:9000}).toBe(8);
      const records=await page.evaluate(()=>audioTestProbe);
      expect(records).toHaveLength(8);
      for(const record of records){expect(record.cancelled).toBe(false);expect(record.endedAt).toBeGreaterThanOrEqual(record.start+record.duration-.04);}
      expect(await page.evaluate(()=>diagnosticAudioScope.nodes.length+diagnosticAudioScope.timers.length)).toBe(0);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});

test("mute cancels pending audio tests and delayed loading cannot resurrect them",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      await page.locator('[data-audio-test-kind="start"]').click();
      await page.waitForFunction(()=>audioTestProbe.length===1);
      await page.locator('#soundToggle').uncheck();
      expect(await page.evaluate(()=>audioTestProbe[0].cancelled)).toBe(true);
      await page.locator('#soundToggle').check();
      await page.evaluate(()=>{
        buffersLoading=new Promise(resolve=>{window.releaseTestBuffers=resolve;});
        window.loadingAudioTest=handleAudioTest({id:"delayed-load",kind:"start",targetClientId:clientId,
          serverInstanceId:lastServerInstanceId,timerTime:serverNow()+1800});
      });
      await page.locator('#soundToggle').uncheck();
      await page.locator('#soundToggle').check();
      await page.evaluate(async()=>{releaseTestBuffers();await loadingAudioTest;});
      expect(await page.evaluate(()=>audioTestProbe.length)).toBe(1);
      expect(await page.evaluate(()=>diagnosticAudioScope?.nodes.length||0)).toBe(0);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});

test("starting the real timer cancels only pending test cues and retains competition scheduling",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      await page.locator('[data-audio-test-kind="warn"]').click();
      await page.waitForFunction(()=>audioTestProbe.length===5);
      await server.start({settings:{rotationSeconds:60,breakSeconds:15,oneShot:false},elapsedBeforePause:48});
      await page.waitForFunction(()=>state.running&&scheduledAudioNodes.length>0);
      expect(await page.evaluate(()=>audioTestProbe.slice(0,5).every(n=>n.cancelled))).toBe(true);
      expect(await page.evaluate(()=>diagnosticAudioScope)).toBe(null);
      expect(await page.evaluate(()=>scheduledAudioNodes.some(n=>!n.cancelled))).toBe(true);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});

test("fallback test timers survive ordinary cleanup but page suspension cancels them",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      await page.evaluate(()=>{
        window.fallbackTests=[];
        window.savedTestBeep=beep;
        beep=(kind,delay=0,scheduled=false,...rest)=>{
          if(scheduled)return false;
          fallbackTests.push(kind);
          return savedTestBeep(kind,delay,scheduled,...rest);
        };
        const scope=currentDiagnosticAudioScope();
        scheduleDiagnosticSound("start",serverNow()+250,scope);
        clearSignalTimers(false,true);
      });
      await expect.poll(()=>page.evaluate(()=>fallbackTests.length)).toBe(1);
      await page.evaluate(()=>{
        const scope=currentDiagnosticAudioScope();
        scheduleDiagnosticSound("minute",serverNow()+250,scope);
        invalidateSignalsForPageSuspension("test-pagehide");
      });
      await page.waitForTimeout(500);
      expect(await page.evaluate(()=>fallbackTests)).toEqual(["start"]);
      expect(await page.evaluate(()=>diagnosticAudioScope)).toBe(null);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});


for(const change of ["profile","primary"])test("audio tests cancel when playback ownership changes: "+change,async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const first=await open(browser,server,"clock-test");
    let second;
    try{
      if(change==="primary")second=await open(browser,server,"new-audio-primary");
      const page=first.page;
      await prepareAudioTestProbe(page);
      await page.locator('[data-audio-test-kind="warn"]').click();
      await page.waitForFunction(()=>audioTestProbe.length===5);
      if(change==="profile")await server.action({type:"soundProfile",soundProfile:"Boulder_JAPAN_CUP_2025"});
      else await server.action({type:"primary",primaryClientId:"new-audio-primary"});
      await expect.poll(()=>page.evaluate(()=>audioTestProbe.every(n=>n.cancelled))).toBe(true);
      expect(await page.evaluate(()=>diagnosticAudioScope)).toBe(null);
      expect(first.errors).toEqual([]);
    }finally{await first.context.close();if(second)await second.context.close();}
  });
});

for(const backend of ["html","gesture-html"])test("test HTML playback has separate ownership and cannot revive after mute: "+backend,async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      const result=await page.evaluate(async backend=>{
        let pauses=0,rejectPlay;
        HTMLMediaElement.prototype.play=function(){return new Promise((resolve,reject)=>{rejectPlay=reject;});};
        HTMLMediaElement.prototype.pause=function(){pauses++;};
        const scope=currentDiagnosticAudioScope();
        const played=backend==="html"?playHtmlAudio("start",scope):playImmediateGestureAudio("start",scope);
        clearSignalTimers(false,true);
        const preserved=scope.htmlAudio.length===1&&pauses===0;
        primarySoundEnabled=false;applySoundPreferenceChange();
        const cancelled=scope.cancelled&&scope.htmlAudio.length===0&&pauses===1;
        primarySoundEnabled=true;applySoundPreferenceChange();
        rejectPlay(new DOMException("cancelled playback","AbortError"));
        await Promise.resolve();await Promise.resolve();
        return {played,preserved,cancelled,oldNodes:scope.nodes.length,
          timerNodes:scheduledAudioNodes.length,scopeGone:diagnosticAudioScope===null};
      },backend);
      expect(result).toEqual({played:true,preserved:true,cancelled:true,oldNodes:0,timerNodes:0,scopeGone:true});
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});

test("synthetic test tones retain their audio-time targets through stopped-state cleanup",async({browser})=>{
  await runFixture(async server=>{
    await server.action({type:"primary",primaryClientId:"clock-test"});
    const {page,context,errors}=await open(browser,server,"clock-test");
    try{
      await prepareAudioTestProbe(page);
      await page.evaluate(()=>{
        const scope=currentDiagnosticAudioScope();
        beepSynthetic("minute",.25,true,"",false,null,null,scope);
        window.syntheticTestNodes=scope.nodes.slice();window.syntheticTestEnds=[];
        for(const item of syntheticTestNodes)item.node.addEventListener("ended",()=>{
          syntheticTestEnds.push({stop:item.stop,endedAt:item.node.context.currentTime,cancelled:Boolean(item.cancelled)});
        });
        clearStoppedTimerSignals();
      });
      await expect.poll(()=>page.evaluate(()=>syntheticTestEnds.length)).toBe(2);
      const result=await page.evaluate(()=>syntheticTestEnds);
      for(const item of result){expect(item.cancelled).toBe(false);expect(item.endedAt).toBeGreaterThanOrEqual(item.stop-.04);}
      expect(await page.evaluate(()=>diagnosticAudioScope.nodes.length)).toBe(0);
      expect(errors).toEqual([]);
    }finally{await context.close();}
  });
});
