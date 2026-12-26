'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, it } = require('node:test');

const uiRoot = path.join(__dirname, '..', '..', 'apps', 'agent-windows', 'src', 'EgressView.Agent.Ui');
const globe = fs.readFileSync(path.join(uiRoot, 'WorldGlobeControl.cs'), 'utf8');
const sphere = fs.readFileSync(path.join(uiRoot, 'WorldGlobeControl.Sphere.cs'), 'utf8');
const windowXaml = fs.readFileSync(path.join(uiRoot, 'MainWindow.xaml'), 'utf8');
const windowCode = fs.readFileSync(path.join(uiRoot, 'MainWindow.xaml.cs'), 'utf8');

describe('Windows Agent globe idle state', () => {
  // What this file is for. The globe is the most expensive thing the window
  // draws, and a globe nobody is looking at costs exactly as much as one
  // somebody is, so the timer is tied to whether the control is on screen.
  it('does not run the animation timer while the globe is off screen', () => {
    assert.match(globe, /if \(IsVisible && rotating && !suspended\)/);
    assert.match(globe, /IsVisibleChanged \+= \(_, _\) => ReconcileTimer\(\);/);
  });

  // P3-130: IsVisible stays true when the window is minimized, so that alone
  // kept a hidden globe turning -- 8.7% of a core on 0.1.127. The window
  // suspends it when minimized and holds it to five frames a second while it
  // is behind another window.
  it('stops while minimized and slows behind other windows', () => {
    assert.match(windowCode, /Globe\.Suspended = WindowState == WindowState\.Minimized;/);
    assert.match(windowCode, /Globe\.FramesPerSecond = IsActive \? chosen : Math\.Min\(chosen, 5\);/);
    for (const event of ['Activated', 'Deactivated', 'StateChanged'])
      assert.ok(windowCode.includes(`${event} += (_, _) => ReconcileGlobeRate();`), `${event} reconciles the globe's rate`);
  });

  // This used to assert the opposite -- that the globe began stopped and the
  // button read "Rotate". That was never a property worth protecting: a still
  // globe hides half its destinations behind it with no sign that they are
  // there, and the Mac Agent has turned by default since it shipped. The
  // assertion above is the one that was doing the work.
  it('turns by default, and says so on the button that stops it', () => {
    assert.match(globe, /private bool rotating = true;/);
    assert.match(windowXaml, /x:Name="RotateButton"[^>]*Content="\{DynamicResource Stop\}"/);
  });

  // P3-221: the map is pictures on a sphere, painted off the window's thread.
  // The wait before painting is asked for on every frame until they are ready,
  // so starting it over each time meant they never came while the globe turned.
  it('paints the map once things settle, off the window thread, and only while shown', () => {
    assert.match(sphere, /if \(settle\.IsEnabled && wanted == awaited\) return;/);
    assert.match(sphere, /new Thread\(/);
    assert.match(sphere, /if \(!IsVisible \|\| !CanUseSphere/);
    assert.match(globe, /if \(SphereReady\) TurnSphere\(\);\s+else InvalidateVisual\(\);/);
  });

  it('keeps the drawing without a graphics card and over Remote Desktop', () => {
    assert.match(sphere, /RenderCapability\.Tier >> 16 >= 1 && !SystemParameters\.IsRemoteSession/);
    assert.ok(globe.includes('if (RenderSphere(drawing, center, radius)) return;'));
  });

  it('sets the last hour apart only in a longer period, and says so', () => {
    assert.match(windowCode, /if \(!GlobeLastHour\.Applies\(selectedMinutes\)\) return null;/);
    assert.match(windowXaml, /x:Name="GlobeRecentNote"[^>]*Text="\{DynamicResource GlobeRecentLines\}"[^>]*Visibility="Collapsed"/);
    assert.match(windowCode, /GlobeRecentNote\.Visibility = Globe\.MarksRecent && Globe\.HasHome/);
  });

  // P3-221: fifteen for whoever never chose, which is told apart by nothing
  // being saved. So nothing may save a rate while the settings are loading.
  it('turns at fifteen unless a rate was chosen, and five while drawn', () => {
    const settings = fs.readFileSync(path.join(uiRoot, 'AgentSettings.cs'), 'utf8');
    assert.match(settings, /value is 3 or 5 or 15 \? value : 15;/);
    assert.match(windowCode, /FrameRateChoice_SelectionChanged\([^)]*\)\s+\{\s+if \(loadingSettings \|\|/);
    assert.match(windowCode, /GlobeFrameRate switch \{ 3 => 0, 5 => 1, _ => 2 \}/);
    assert.match(globe, /SphereReady \? framesPerSecond : Math\.Min\(framesPerSecond, DrawnFramesPerSecond\)/);
  });
});
