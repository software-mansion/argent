export const INSPECT_NO_DEVTOOLS_HOOK_ERROR =
  "React DevTools hook (__REACT_DEVTOOLS_GLOBAL_HOOK__) is not present in this app's JavaScript runtime. " +
  "Component inspection requires a development build with React DevTools enabled. " +
  "Likely causes: (1) the app is a release/production build — DevTools is stripped to reduce bundle size; " +
  "(2) you connected to the wrong JS runtime; (3) this isn't a React (Native) app. " +
  "Fix: rebuild in debug/dev mode (e.g. `npx react-native run-ios` without --configuration Release; for Expo, run a dev client).";

export const INSPECT_NO_RENDERER_ERROR =
  "React DevTools hook is present but no renderer has registered yet. " +
  "Component inspection requires the React renderer to be attached — wait for the app to render its first commit, then retry. " +
  "If this persists, confirm the app is a React (Native) app running in development mode.";

export const INSPECT_NO_FIBER_ROOT_ERROR =
  "React DevTools is attached but no fiber root has mounted yet. " +
  "Wait for the app to render its first frame and retry.";

/**
 * JS script that calls getInspectorDataForViewAtPoint at (x, y) and pushes the
 * component chain back through the __argent_callback binding, tagged with
 * requestId for correlation.
 *
 * Walks up from data.closestInstance via .return pointers, so components
 * sharing a name still resolve to the right instance. RN 0.81+ returns no
 * closestInstance and data.componentStack (a string) is parsed instead.
 *
 * Fabric's findNodeAtPoint walks the shadow tree, so a visited tab that
 * react-native-screens keeps mounted with activityState 0 or 1 can win the
 * hit even after the user has left that tab. When the hit fiber sits under
 * an inactive screen or an unfocused pager page, the script ignores that
 * result and hit-tests the remaining tree, matching the skip already used
 * by debugger-component-tree.
 *
 * Hit-test anchor: Fabric uses the host fiber's public instance; Paper uses the
 * FiberRoot container tag, because its first host fiber is often a sibling
 * subtree that does not contain the point (Paper builds without a containerTag
 * fall back to the host fiber).
 *
 * (x, y) are screen points. Both architectures hit-test in the React Native root
 * view's own points. With subtractRootOffset (a Mac app, whose x and y count from
 * the window's corner, title bar included), the script subtracts the root view's
 * offset in the window: the title bar height in a react-native-macos window. On
 * Fabric that is the anchor's measureInWindow minus its page position. Paper's
 * measureInWindow counts from the window's content view, below the title bar, so
 * there the offset is the window height (Dimensions 'window', the window frame)
 * minus the height of a root container that fills the content view's width from
 * its top-left corner; any other root keeps (0, 0). JS cannot read the content view's
 * height, so a native view below the root (a footer) counts as title bar: the tool
 * text sends callers to describe. Other platforms pass the point
 * as given: on Android an edge-to-edge app's viewport offset is minus the status bar.
 *
 * Frames come from _debugStack (bundled, needs symbolication) or _debugSource,
 * which is already a real source path and is flagged `original: true`.
 *
 * Missing hook / renderer / fiber root report through the same callback error
 * channel instead of throwing, so a release build yields a diagnosis rather
 * than a TypeError.
 */
export function makeInspectScript(
  x: number,
  y: number,
  requestId: string,
  opts: { subtractRootOffset?: boolean } = {}
): string {
  const noHookMsg = JSON.stringify(INSPECT_NO_DEVTOOLS_HOOK_ERROR);
  const noRendererMsg = JSON.stringify(INSPECT_NO_RENDERER_ERROR);
  const noRootMsg = JSON.stringify(INSPECT_NO_FIBER_ROOT_ERROR);
  // Escape as a JS string literal (as the network detail script does);
  // requestId is a randomUUID today, so this is defense-in-depth.
  const ridLiteral = JSON.stringify(requestId);
  return `(function() {
  function __argent_fail(msg) {
    __argent_callback(JSON.stringify({requestId:${ridLiteral},type:'inspect_result',error:msg}));
  }
  try {
  var hook = (typeof globalThis !== 'undefined' ? globalThis : window).__REACT_DEVTOOLS_GLOBAL_HOOK__;
  if (!hook) { __argent_fail(${noHookMsg}); return; }
  if (!hook.renderers || typeof hook.renderers.values !== 'function' || hook.renderers.size === 0) {
    __argent_fail(${noRendererMsg}); return;
  }
  if (typeof hook.getFiberRoots !== 'function') { __argent_fail(${noRendererMsg}); return; }

  // Pick the renderer + root that hosts the real app UI. Secondary reconcilers
  // (react-native-skia, react-native-svg, ...) register their own renderer and
  // often take id 1, whose roots contain only that library's nodes. Walk every
  // renderer's roots and keep the (renderer, root) pair with the largest fiber
  // subtree, then run getInspectorDataForViewAtPoint against that renderer.
  var renderer = null, root = null, _best = -1;
  if (hook.renderers && typeof hook.renderers.forEach === 'function') {
    hook.renderers.forEach(function(_r, _id) {
      var _rs;
      try { _rs = hook.getFiberRoots(_id); } catch (e) { return; }
      if (!_rs) return;
      _rs.forEach(function(_rt) {
        var _sz = 0, _stk = [_rt.current];
        while (_stk.length > 0 && _sz < 20000) {
          var _nd = _stk.pop();
          if (!_nd) continue;
          _sz++;
          if (_nd.child) _stk.push(_nd.child);
          if (_nd.sibling) _stk.push(_nd.sibling);
        }
        if (_sz > _best) { _best = _sz; renderer = _r; root = _rt; }
      });
    });
  }
  if (!renderer || !root) {
    renderer = Array.from(hook.renderers.values())[0];
    var _legacy = hook.getFiberRoots(1);
    root = _legacy ? Array.from(_legacy)[0] : null;
  }
  if (!renderer || !root || !root.current) { __argent_fail(${noRootMsg}); return; }

  var useFabric = typeof nativeFabricUIManager !== 'undefined';

  function findHostFiber(f, d) {
    if (!f || d > 30) return null;
    if (typeof f.type === 'string' && f.stateNode) {
      if (useFabric && f.stateNode.node) return f;
      // Old-arch (Paper) host fibers may expose stateNode.canonical (newer RN)
      // OR a bare ReactNativeFiberHostComponent whose native tag lives directly
      // on stateNode._nativeTag (RN 0.81 on the legacy bridge). Recognise both,
      // mirroring component-tree.ts getHostInfo. Without the _nativeTag fallback
      // findHostFiber returns nothing and the script throws 'no host fiber'.
      if (!useFabric && (f.stateNode.canonical || typeof f.stateNode._nativeTag === 'number')) return f;
    }
    return findHostFiber(f.child, d + 1) || null;
  }

  // Resolve the host instance to hand to getInspectorDataForViewAtPoint.
  // When a canonical wrapper exists (Fabric, and newer Paper), its publicInstance
  // IS the inspectedView -- return it as-is, even when null. On Fabric the
  // publicInstance is realized lazily, so a freshly-mounted host fiber can have
  // canonical.publicInstance === null; the prior code handed that null straight
  // through (the renderer fast-fails into our try/catch). We must NOT substitute
  // the raw stateNode on a canonical path -- a raw Fabric stateNode is not a valid
  // inspectedView, so the renderer logs and never invokes the callback (the
  // inspect request would hang). Returning publicInstance as-is preserves the
  // prior behavior on every canonical path exactly.
  // Paper without canonical: the bare ReactNativeFiberHostComponent stateNode is
  // itself a valid inspectedView -- it carries _internalFiberInstanceHandleDEV and
  // findNodeHandle() reads its _nativeTag, which is exactly what the renderer's
  // Paper branch needs. This is the RN 0.81 legacy-bridge case that previously
  // produced 'no host fiber'.
  function getInspectRef(f) {
    var sn = f.stateNode;
    if (sn.canonical) return sn.canonical.publicInstance;
    return sn;
  }

  function isHostFiber(f) {
    if (!f || typeof f.type !== 'string' || !f.stateNode) return false;
    if (useFabric && f.stateNode.node) return true;
    if (!useFabric && (f.stateNode.canonical || typeof f.stateNode._nativeTag === 'number')) return true;
    return false;
  }

  // Same inactive-screen rule as component-tree.ts: react-native-screens uses
  // activityState (0=inactive, 1=transitioning away, 2=active) and pagers use
  // isPageFocused. A Fabric hit inside one of those subtrees is not on screen.
  function isInactiveScreen(f) {
    var p = f && f.memoizedProps;
    if (!p) return false;
    if (p.activityState === 0 || p.activityState === 1) return true;
    if (p.isPageFocused === false) return true;
    return false;
  }

  function fiberIsHidden(fiber) {
    var f = fiber, depth = 0;
    while (f && depth < 200) {
      if (isInactiveScreen(f)) return true;
      f = f.return;
      depth++;
    }
    return false;
  }

  function itemsFromFiber(fiber) {
    var items = [];
    var depth = 0;
    var f = fiber;
    while (f && depth < 200) {
      var name = getCompName(f);
      if (name) {
        items.push({ name: name, frame: getFrame(f) });
      }
      f = f.return;
      depth++;
    }
    return items;
  }

  function pointInRect(px, py, rect) {
    return rect && px >= rect.x && py >= rect.y && px <= rect.x + rect.w && py <= rect.y + rect.h;
  }

  function getCompName(f) {
    var t = f.type;
    if (!t || typeof t === 'string') return null;
    if (typeof t === 'function') return t.displayName || t.name || null;
    if (typeof t === 'object') {
      var inner = t.render || t.type;
      if (inner && typeof inner === 'function') return inner.displayName || inner.name || null;
      return t.displayName || null;
    }
    return null;
  }

  function parseFrame(stack) {
    if (!stack) return null;
    var s = typeof stack === 'string' ? stack : (stack.stack || '');
    var lines = s.split('\\n').slice(1).filter(function(l){ return l.trim().startsWith('at '); });
    var target = lines[1] || lines[0];
    if (!target) return null;
    var m = target.trim().match(/at (?:([^\\s(]+) \\()?([^)]+):(\\d+):(\\d+)\\)?/);
    return m ? { fn: m[1]||'anon', file: m[2], line: parseInt(m[3]), col: parseInt(m[4]) } : null;
  }

  function getFrame(fiber) {
    var frame = parseFrame(fiber._debugStack);
    if (frame) return frame;
    var ds = fiber._debugSource;
    if (ds && ds.fileName) {
      return { fn: 'component', file: ds.fileName, line: ds.lineNumber || 0, col: ds.columnNumber || 0, original: true };
    }
    return null;
  }

  // On the RN runtimes observed live (RN 0.81.x + Hermes, legacy bridge),
  // getInspectorDataForViewAtPoint does not return a walkable data.closestInstance
  // -- closestInstance is absent and data.componentStack (a React component-stack
  // STRING) carries the result instead. Lines look like:
  //   "    at View (http://.../index.bundle//...:10685:19)"
  //   "    at RCTView (<anonymous>)"
  //   "    at f (address at http://.../InternalBytecode.js:1:2)"  // Hermes internal
  // Parse the component frames out of it. Bundle locations (file:line:col) are
  // handed back as unsymbolicated frames so the tool layer /symbolicate's them
  // exactly like _debugStack frames. Host primitives (<anonymous>, no source)
  // and Hermes bytecode/native frames (file token with a space or '<', e.g.
  // "address at <url>") are dropped -- only a clean source/bundle path is
  // symbolicatable and corresponds to an app component.
  function itemsFromComponentStack(cs) {
    var out = [];
    var lines = cs.split('\\n');
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/^\\s*at (.+) \\(([^()]*)\\)\\s*$/);
      if (!m) continue;
      var lm = m[2].match(/^(.*):(\\d+):(\\d+)$/);
      if (!lm) continue;
      if (/[ <]/.test(lm[1])) continue;
      out.push({ name: m[1], frame: { fn: m[1], file: lm[1], line: parseInt(lm[2]), col: parseInt(lm[3]) } });
    }
    return out;
  }

  // Choose the anchor view for getInspectorDataForViewAtPoint.
  // On Paper (old arch) the FiberRoot container is the universal ancestor of the
  // app's views, so findSubviewIn scoped to it hit-tests the whole screen. The
  // first host fiber is NOT a safe anchor on RN 0.81: it is frequently a sibling
  // subtree (a gesture / overlay root) that does not contain the touch point, so
  // findSubviewIn then returns nothing for EVERY coordinate. Anchor at the
  // container's native tag (with the root fiber as the handle the renderer's
  // old-arch branch guard checks). Fabric keeps the host-fiber path (its
  // container shape differs); older Paper builds without a containerTag also fall
  // back to the host fiber.
  // foundAnchor distinguishes "no anchor at all" (real 'no host fiber') from
  // "anchor found but ref is intentionally null" (Fabric host fiber whose
  // publicInstance is not yet realized -- we pass null through unchanged, as the
  // pre-container-anchor code did, rather than reporting no host fiber).
  var inspectRef = null;
  var foundAnchor = false;
  var hostFiberForOffset = null;
  var containerInfo = root.current && root.current.stateNode && root.current.stateNode.containerInfo;
  if (!useFabric && containerInfo && typeof containerInfo.containerTag === 'number') {
    inspectRef = { _nativeTag: containerInfo.containerTag, _internalFiberInstanceHandleDEV: root.current };
    foundAnchor = true;
  } else {
    var hostFiber = findHostFiber(root.current.child, 0);
    if (hostFiber) { inspectRef = getInspectRef(hostFiber); foundAnchor = true; hostFiberForOffset = hostFiber; }
  }
  if (!foundAnchor) { __argent_callback(JSON.stringify({requestId:${ridLiteral},type:'inspect_result',error:'no host fiber'})); return; }

  // A react-native export (UIManager, Dimensions) found among Metro's modules,
  // the way debugger-component-tree finds them.
  function findRNExport(name) {
    if (typeof __r !== 'function') return null;
    if (typeof __r.getModules === 'function') {
      var _mods = __r.getModules();
      for (var _entry of _mods) {
        if (!_entry[1].isInitialized) continue;
        try { var m = __r(_entry[0]); if (m && m[name]) return m[name]; } catch (e) {}
      }
      return null;
    }
    for (var i = 0; i < 300; i++) {
      try { var m2 = __r(i); if (m2 && m2[name]) return m2[name]; } catch (e) {}
    }
    return null;
  }

  function measureHost(fiber, done) {
    var called = false;
    function finish(rect) { if (called) return; called = true; done(rect); }
    setTimeout(function() { finish(null); }, 400);
    try {
      if (useFabric) {
        var pi = fiber.stateNode.canonical && fiber.stateNode.canonical.publicInstance;
        if (pi && typeof pi.measureInWindow === 'function') {
          pi.measureInWindow(function(mx, my, mw, mh) {
            finish({ x: mx, y: my, w: mw, h: mh });
          });
          return;
        }
        var node = fiber.stateNode.node;
        if (node && typeof nativeFabricUIManager !== 'undefined' &&
            typeof nativeFabricUIManager.measure === 'function') {
          nativeFabricUIManager.measure(node, function(_a, _b, w, h, px, py) {
            finish({ x: px, y: py, w: w, h: h });
          });
          return;
        }
        finish(null);
        return;
      }
      var tag = fiber.stateNode.canonical && typeof fiber.stateNode.canonical.nativeTag === 'number'
        ? fiber.stateNode.canonical.nativeTag
        : fiber.stateNode._nativeTag;
      var uim = findRNExport('UIManager');
      if (uim && typeof uim.measureInWindow === 'function' && typeof tag === 'number') {
        uim.measureInWindow(tag, function(mx, my, mw, mh) {
          finish({ x: mx, y: my, w: mw, h: mh });
        });
        return;
      }
      finish(null);
    } catch (e) { finish(null); }
  }

  // Hit-test only the visible fiber tree. Used when RN's inspector returns a
  // fiber under an inactive screen: Fabric still sees that mounted tab in the
  // shadow tree, so the first hit is discarded and this walk picks the deepest
  // visible host that contains the point.
  function hitTestVisibleTree(px, py, done) {
    var hits = [];
    var pending = 1;
    var finished = false;
    function checkDone() {
      if (finished || pending > 0) return;
      finished = true;
      var best = null;
      for (var i = 0; i < hits.length; i++) {
        var hit = hits[i];
        if (!best || hit.depth > best.depth || (hit.depth === best.depth && hit.area < best.area)) {
          best = hit;
        }
      }
      done(best ? best.fiber : null);
    }
    function walk(f, depth) {
      if (!f || depth > 2000) return;
      if (isInactiveScreen(f)) {
        walk(f.sibling, depth);
        return;
      }
      if (isHostFiber(f)) {
        pending++;
        measureHost(f, function(rect) {
          pending--;
          if (pointInRect(px, py, rect)) {
            hits.push({ fiber: f, depth: depth, area: rect.w * rect.h });
          }
          checkDone();
        });
      }
      walk(f.child, depth + 1);
      walk(f.sibling, depth);
    }
    walk(root.current, 0);
    pending--;
    checkDone();
  }

  // Calls done(dx, dy) with the root view's offset in the window, or (0, 0)
  // when it is not wanted or cannot be measured (no measure API).
  function withRootOffset(done) {
    var _called = false;
    function finish(dx, dy) { if (_called) return; _called = true; done(dx, dy); }
    if (!${opts.subtractRootOffset ? "true" : "false"} || !inspectRef) { finish(0, 0); return; }
    if (!useFabric) {
      // Only the root container fills the content view, so a host-fiber anchor
      // (no containerTag) gives no title bar height.
      var _uim = containerInfo && typeof containerInfo.containerTag === 'number' ? findRNExport('UIManager') : null;
      var _dims = _uim ? findRNExport('Dimensions') : null;
      var _win = _dims && typeof _dims.get === 'function' ? _dims.get('window') : null;
      if (!_uim || typeof _uim.measureInWindow !== 'function' || !_win || !(_win.width > 0)) { finish(0, 0); return; }
      setTimeout(function() { finish(0, 0); }, 600);
      try {
        _uim.measureInWindow(containerInfo.containerTag, function(cx, cy, cw, ch) {
          var _bar = _win.height - ch;
          var _fills = Math.abs(cx) < 1 && Math.abs(cy) < 1 && Math.abs(cw - _win.width) <= 1;
          finish(0, _fills && _bar > 0 && _bar <= 120 ? _bar : 0);
        });
      } catch (e) { finish(0, 0); }
      return;
    }
    var anchorNode = hostFiberForOffset && hostFiberForOffset.stateNode && hostFiberForOffset.stateNode.node;
    if (typeof inspectRef.measureInWindow !== 'function' || !anchorNode ||
        typeof nativeFabricUIManager.measure !== 'function') { finish(0, 0); return; }
    setTimeout(function() { finish(0, 0); }, 600);
    try {
      inspectRef.measureInWindow(function(wx, wy) {
        nativeFabricUIManager.measure(anchorNode, function(_x, _y, _w, _h, px, py) {
          finish(wx - px, wy - py);
        });
      });
    } catch (e) { finish(0, 0); }
  }

  withRootOffset(function(dx, dy) {
  try {
  renderer.rendererConfig.getInspectorDataForViewAtPoint(
    inspectRef, Math.round(${x} - dx), Math.round(${y} - dy),
    function(data) {
      function emit(items) {
        __argent_callback(JSON.stringify({ requestId:${ridLiteral}, type:'inspect_result', x:${Math.round(x)}, y:${Math.round(y)}, items:items }));
      }
      function itemsFromData(result) {
        if (result && result.closestInstance) return itemsFromFiber(result.closestInstance);
        if (result && typeof result.componentStack === 'string' && result.componentStack.length > 0) {
          return itemsFromComponentStack(result.componentStack);
        }
        var items = [];
        var hi = (result && result.hierarchy) || [];
        for (var i = 0; i < hi.length; i++) {
          items.push({ name: hi[i].name, frame: null });
        }
        return items;
      }

      var fiber = data.closestInstance;
      if (fiber && fiberIsHidden(fiber)) {
        hitTestVisibleTree(${Math.round(x)}, ${Math.round(y)}, function(visibleFiber) {
          emit(visibleFiber ? itemsFromFiber(visibleFiber) : itemsFromData(data));
        });
        return;
      }

      emit(itemsFromData(data));
    }
  );
  } catch (e) {
    __argent_fail('Inspect script crashed: ' + (e && e.message ? e.message : String(e)));
  }
  });
  return 'ok';
  } catch (e) {
    __argent_fail('Inspect script crashed: ' + (e && e.message ? e.message : String(e)));
  }
})()`;
}
