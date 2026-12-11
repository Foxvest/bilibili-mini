const electron = require('electron');
const app = electron.app;
const ipc = electron.ipcMain;
const dialog = electron.dialog;
const globalShortcut = electron.globalShortcut;
const Menu = electron.Menu;
const utils = require('./js/utils.js');

// 禁用安全提示
// https://www.electronjs.org/docs/tutorial/security
// 目前electron会弹3个安全提示
// 1、CSP要求禁用unsafe-eval，但这会造成Vue template无法运行时编译，这对我们影响很大，整个index大概都要重写，懒的搞
// 2、enableBlinkFeature按照文档不传参默认是关闭的，但是不知道为什么我这里默认是开启的，我传false也关不掉，所以也不管了
// 3、最后一个禁用remote模块，全部线程间传递都改用ipc，但是这同样涉及到非常多改动，懒得改
// 反正我们的代码也都是本地的，我们完全不执行远程代码，应该不会有安全问题
process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = true;

const platform = process.platform.startsWith('win') ? 'win' : process.platform;

// 拦截所有 webContents（含 webview 内部页面）发起的非 http(s) 协议跳转
// B 站页面里的 m-open-app 组件会用 bilibili:// 唤起手机 App，
// 桌面端没有注册这个协议，系统会弹出「获取打开此 bilibili 链接的应用」对话框。
// 这个拦截必须在主进程做：渲染进程的 will-navigate 只能拦住主框架导航，
// 而自定义协议的唤起请求在 Electron 里由 webContents 直接交给系统处理
app.on('web-contents-created', (event, contents) => {
  const isExternalProtocol = (url) => {
    return !/^https?:/i.test(url) && !url.startsWith('file://') && !url.startsWith('devtools://') &&
           !url.startsWith('blob:') && !url.startsWith('data:') && !url.startsWith('about:');
  };
  // 新开窗口：只允许 http(s)，其它协议一律拦掉
  contents.on('new-window', (e, url) => {
    if( isExternalProtocol(url) ) {
      utils.log(`主进程：拦截 new-window 非http协议 ${url.slice(0, 60)}`);
      e.preventDefault();
    }
  });
  // Electron 11 里 window.open 也可以走 setWindowOpenHandler
  if( typeof contents.setWindowOpenHandler === 'function' ) {
    contents.setWindowOpenHandler(({ url }) => {
      if( isExternalProtocol(url) ) {
        utils.log(`主进程：拦截 windowOpenHandler 非http协议 ${url.slice(0, 60)}`);
        return { action: 'deny' };
      }
      return { action: 'allow' };
    });
  }
  // 即将跳转
  contents.on('will-navigate', (e, url) => {
    if( isExternalProtocol(url) ) {
      utils.log(`主进程：拦截 will-navigate 非http协议 ${url.slice(0, 60)}`);
      e.preventDefault();
    }
  });
  // 重定向
  contents.on('will-redirect', (e, url) => {
    if( isExternalProtocol(url) ) {
      utils.log(`主进程：拦截 will-redirect 非http协议 ${url.slice(0, 60)}`);
      e.preventDefault();
    }
  });
});

// handle uncaught exception
process.on('uncaughtException', (err) => {
  console.error('主线程意外报错', err);
  utils.error(`主线程意外报错\n${err}`);
  dialog.showErrorBox('肥肠抱歉',
    '好像似乎也许可能出现了意料之外的错误，建议您关闭程序后重新打开。\n程序根目录下有一个名为 bilimini.log 的文件，记录了最近的运行情况，可用于排查问题。');
});

// 未处理的 Promise 拒绝只记录日志，不弹窗
// 网页里大量异步请求失败都会走到这里，弹窗会严重干扰使用
process.on('unhandledRejection', (reason) => {
  utils.error(`未处理的Promise拒绝\n${reason && reason.message ? reason.message : reason}`);
});

// Keep a global reference of the window object, if you don't, the window will
// be closed automatically hen the JavaScript object is garbage collected.
var mainWindow = null, mainWindowIsClosed = null;
// 侧栏展开状态（null=收起，'left'=左侧竖栏，'bottom'=底部横条）与基准边界
var sidebarMode = null;
var baseContentBounds = null;
function openMainWindow() {
  utils.log('主窗口：开始创建');
  if( mainWindow ) {
    utils.log('主窗口：检测到主窗口已存在，正在关闭她');
    mainWindow.close();
    utils.log('主窗口：原主窗口已关闭');
  }
  // 根据透明度设置决定是否要创建transparent窗口
  // 不论在windows还是在mac下，正常窗口都会比transparent窗口多一个好看的阴影
  // 所以我们不希望为了方便始终使用transparent
  var opacity = utils.config.get('opacity'),
      windowParams = {width: 375, height: 500, frame: false};
  if( opacity < 1 ) {
    windowParams.transparent = true;
    windowParams.opacity = opacity;
  }
  // 新增两个参数，第一是electron 5.0的安全性要求 ↓
  // https://www.electronjs.org/docs/tutorial/security#2-do-not-enable-nodejs-integration-for-remote-content
  // 但是这个参数对架构改动实在太大了，根本不想改。而且bilimini限制了代码只访问b站域名的内容，大体上不会有太多安全问题，所以直接把这个安全要求忽略掉了
  // 第二个参数是webview在5.0里默认被禁用了，又是个breaking change。。我人都傻了
  windowParams.webPreferences = {
    nodeIntegration: true,
    webviewTag: true,
    enableRemoteModule: true
  }
  mainWindow = new electron.BrowserWindow(windowParams);
  mainWindow.loadURL('file://' + __dirname + '/index.html');
  mainWindow.setAlwaysOnTop(true, 'torn-off-menu');
  // 主窗口移动/缩放时，侧栏窗口同步跟随，两者始终贴合。
  // move/resize 触发非常频繁，用 requestAnimationFrame 级别节流（16ms）避免卡顿
  let followTimer = null;
  const followSidebar = () => {
    if( followTimer ) return;
    followTimer = setTimeout(() => {
      followTimer = null;
      if( sidebarWindow && !sidebarWindow.isDestroyed() && sidebarWindow.isVisible() ) {
        positionSidebar();
      }
    }, 16);
  };
  mainWindow.on('move', followSidebar);
  mainWindow.on('resize', followSidebar);
  // 主窗口隐藏（老板键 Ctrl+E）或最小化时，侧栏必须跟着隐藏，
  // 否则会孤零零留在桌面上；而且主窗口坐标不变，鼠标移到原位置还会误触发侧栏
  const hideSidebarWithMain = () => {
    clearTimeout(sidebarHideTimer);
    if( sidebarWindow && !sidebarWindow.isDestroyed() ) {
      sidebarWindow.hide();
    }
  };
  mainWindow.on('minimize', hideSidebarWithMain);
  mainWindow.on('hide', hideSidebarWithMain);
  mainWindow.on('restore', () => {
    if( sidebarPinned ) showSidebar();
  });
  mainWindow.on('show', () => {
    if( sidebarPinned ) showSidebar();
  });
  mainWindow.on('closed', () => {
    // 注意：主窗口会因为「透明度在 1 与 <1 之间切换」被主动重建
    // （openMainWindow 里先 close 旧的、再 new 新的）。
    // 此时 closed 事件是异步触发的，可能晚于新窗口创建，
    // 若无条件把 mainWindow 置 null，就会把刚建好的新窗口引用丢掉，
    // 之后所有「主窗口操作」（含配置窗口的显示/关闭）全部失效。
    // 所以只在「确实是最后一个窗口」时才置空并启动退出计时
    const win = mainWindow;
    utils.log('主窗口：已关闭');
    // 用 setImmediate 等本轮创建逻辑跑完，再看引用是否已被新窗口替换
    setImmediate(() => {
      if( mainWindow && mainWindow !== win && !mainWindow.isDestroyed() ) {
        // 已经被新窗口替换，不做任何清理
        utils.log('主窗口：重建完成，跳过退出计时');
        return;
      }
      mainWindow = null;
      // 主窗口关闭后如果3s都没有重新创建，就认为程序是被不正常退出了（例如windows下直接alt+f4），关闭整个程序
      if( platform != 'darwin' ) {
        mainWindowIsClosed = setTimeout(() => {
          // 再次确认期间没有新窗口建起来
          if( mainWindow && !mainWindow.isDestroyed() ) return;
          utils.log('主窗口：关闭超过 3s 未重新创建，程序自动退出');
          app.quit();
        }, 3000);
      }
    });
  });
  clearTimeout(mainWindowIsClosed);
  utils.log('主窗口：已创建');
  // mainWindow.webContents.openDevTools();
}

function initMainWindow() {
  ipc.on('recreate-main-window', openMainWindow);
  ipc.on('close-main-window', () => {
    if( platform == 'darwin' ) {
      mainWindow.close();
      selectPartWindow.hide();
      configWindow.hide();
    } else {
      app.quit();
    }
  });
  openMainWindow();
}

// 初始化选分p窗口
var selectPartWindow = null;
function initSelectPartWindow() {
  utils.log('选p窗口：开始创建');
  selectPartWindow = new electron.BrowserWindow({
    width: 200, height: 300, frame: false, show: false,
    webPreferences: {
      nodeIntegration: true,
      enableRemoteModule: true
    }
  });
  selectPartWindow.loadURL('file://' + __dirname + '/selectP.html');
  selectPartWindow.setAlwaysOnTop(true, 'modal-panel');
  selectPartWindow.on('closed', () => {
    selectPartWindow = null;
    utils.log('选p窗口：已关闭');
  });
  utils.log('选p窗口：已创建');
  // 切换、可开可关
  ipc.on('toggle-select-part-window', () => {
    if( selectPartWindow && selectPartWindow.isVisible() ) {
      selectPartWindow.hide();
    } else {
      showSelectPartWindow();
    }
  });
  // 仅开启
  ipc.on('show-select-part-window', showSelectPartWindow);
  // selectPartWindow.openDevTools();
}

function showSelectPartWindow() {
  utils.log('选p窗口：打开');
  if( !mainWindow || !selectPartWindow ) {
    return;
  }
  var p = mainWindow.getPosition(), s = mainWindow.getSize(),
      pos = [p[0] + s[0] + 10, p[1]];
  selectPartWindow.setPosition(pos[0], pos[1]);
  selectPartWindow.show();
}

// 初始化设置窗口
var configWindow = null;
function initConfigWindow() {
  utils.log('设置窗口：开始创建');
  configWindow = new electron.BrowserWindow({
    width: 200, height: 260, frame: false, show: false,
    webPreferences: {
      nodeIntegration: true,
      enableRemoteModule: true,
    }
  });
  configWindow.loadURL('file://' + __dirname + '/config.html');
  configWindow.setAlwaysOnTop(true, 'modal-panel');
  configWindow.on('closed', () => {
    configWindow = null;
    utils.log('设置窗口：已关闭');
  });
  utils.log('设置窗口：已创建');
  // 切换、可开可关
  ipc.on('toggle-config-window', () => {
    if( configWindow && configWindow.isVisible() ) {
      configWindow.hide();
    } else {
      showConfigWindow();
    }
  });
  // 仅开启
  ipc.on('show-config-window', showConfigWindow);
  // configWindow.openDevTools();
}

function showConfigWindow() {
  utils.log('设置窗口：打开');
  if( !mainWindow || !configWindow ) {
    return;
  }
  var p = mainWindow.getPosition(), s = configWindow.getSize(),
      pos = [p[0] - s[0] - 10, p[1]];
  configWindow.setPosition(pos[0], pos[1]);
  configWindow.show();
}

function initExchangeMessageForRenderers() {
  // 转发分p数据，真的只能用这么蠢的方法实现么。。。
  ipc.on('update-part', (ev, args) => {
    if( !args && selectPartWindow && selectPartWindow.isVisible() ) {
      selectPartWindow.hide();
    } else {
      selectPartWindow && selectPartWindow.webContents.send('update-part', args);
    }
  });
  // 转发番剧分p消息，这俩的格式是不一样的，番剧的分p里带了playurl
  ipc.on('update-bangumi-part', (ev, args) => {
    selectPartWindow && selectPartWindow.webContents.send('update-bangumi-part', args);
  });
  // 转发当前webview的url地址给分p页面，方便分p页面判断当前位置
  ipc.on('url-changed', (ev, args) => {
    selectPartWindow && selectPartWindow.send('url-changed', args);
  });
  // 转发选p消息
  ipc.on('select-part', (ev, args) => {
    mainWindow && mainWindow.webContents.send('select-part', args);
  });
  // 番剧选P
  ipc.on('select-bangumi-part', (ev, args) => {
    mainWindow && mainWindow.webContents.send('select-bangumi-part', args);
  });
  // 设置主窗口透明度
  ipc.on('set-opacity', () => {
    const opacity = Number(utils.config.get('opacity'));
    mainWindow && mainWindow.setOpacity(opacity);
    // 侧栏窗口跟随同一透明度，避免出现一个透明一个不透明
    if( sidebarWindow && !sidebarWindow.isDestroyed() ) {
      sidebarWindow.setOpacity(opacity);
    }
    // 关键：窗口级 setOpacity 对硬件加速的视频层无效（视频用 GPU 独立合成，
    // 表现为视频页里调透明度完全没变化）。这里额外通知网页在内部套一层 CSS opacity，
    // 由页面自己把内容整体变透明，覆盖 GPU 视频层
    if( mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents ) {
      mainWindow.webContents.send('apply-opacity', opacity);
    }
  });
}

// 当主窗口收到各种消息时的反应
function initActionOnMessage() {
  // 由主进程执行窗口缩放
  // 渲染进程里通过 remote.setBounds 在部分 Windows + 高DPI 环境下会静默失败（窗口尺寸不改变），
  // 改为统一交给主进程处理，并且用 setContentSize/setContentBounds 保证「内容区」尺寸精确，
  // 因为 frameless 窗口下 setBounds 的宽高在部分 DPI 缩放下会被系统二次换算
  ipc.on('resize-main-window', (ev, bounds) => {
    if( !mainWindow || mainWindow.isDestroyed() ) return;
    // 窗口最小化时 Windows 不接受尺寸修改，先恢复再设置，否则这次调整会被静默丢弃
    if( mainWindow.isMinimized() ) {
      utils.log('主进程：窗口处于最小化状态，先恢复');
      mainWindow.restore();
    }
    utils.log(`主进程：设置窗口 content=${bounds.width}x${bounds.height} @ ${bounds.x},${bounds.y}`);
    baseContentBounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height)
    };
    // 侧栏展开期间程序又要改窗口尺寸：按方向把侧栏占用的那部分补回去，
    // 保证网页始终按 bounds 给出的尺寸显示
    let applyBounds = {
      x: baseContentBounds.x,
      y: baseContentBounds.y,
      width: baseContentBounds.width,
      height: baseContentBounds.height
    };
    if( sidebarMode === 'left' ) {
      applyBounds.x -= 38;
      applyBounds.width += 38;
    } else if( sidebarMode === 'bottom' ) {
      applyBounds.height += 36;
    }
    mainWindow.setContentBounds(applyBounds);
  });
  // 侧栏从窗口左侧向外伸出：窗口整体向左加宽，网页内容在屏幕上的位置保持不变。
  // 主进程记录「不含侧栏的基准边界」，展开时向左扩，收起时还原，避免反复累加误差
  // 侧栏从窗口某一侧向外伸出：'left' 向左扩 38px（竖排），'bottom' 向下扩 36px（横排）。
  // 网页内容在屏幕上的位置与尺寸保持不变，只是多出一条工具栏。
  // 传 false 表示收起。
  ipc.on('sidebar-extend', (ev, mode) => {
    if( !mainWindow || mainWindow.isDestroyed() ) return;
    if( mainWindow.isMinimized() ) {
      try { mainWindow.restore(); } catch(e) {}
    }
    const SIDEBAR_W = 38;   // 左侧竖栏宽度
    const BOTTOM_H = 36;    // 底部横条高度

    // 读取「可信的」窗口边界。
    // 窗口最小化（含 Electron 误报的最小化状态）时 getContentBounds 会返回
    // {-21334,-21334,0,0} 这种占位值，拿它当基准会把窗口设成 0×0 导致窗口消失。
    // getNormalBounds 在最小化时仍返回还原后的真实边界，优先用它。
    const readBounds = () => {
      const c = mainWindow.getContentBounds();
      const validC = c.width > 0 && c.height > 0 && c.x > -10000 && c.y > -10000;
      if( validC ) return c;
      const n = mainWindow.getNormalBounds();
      const validN = n.width > 0 && n.height > 0 && n.x > -10000 && n.y > -10000;
      return validN ? n : null;
    };

    // 先还原到基准（无论当前是左边还是底部伸出）
    if( sidebarMode ) {
      const cur = readBounds();
      if( !cur ) { sidebarMode = null; return; }
      if( sidebarMode === 'left' ) {
        const width = cur.width > SIDEBAR_W ? cur.width - SIDEBAR_W : cur.width;
        mainWindow.setContentBounds({
          x: cur.x + SIDEBAR_W, y: cur.y,
          width: width, height: cur.height
        });
      } else {
        const height = cur.height > BOTTOM_H ? cur.height - BOTTOM_H : cur.height;
        mainWindow.setContentBounds({
          x: cur.x, y: cur.y,
          width: cur.width, height: height
        });
      }
      sidebarMode = null;
    }

    if( !mode ) {
      utils.log('侧栏：收起');
      return;
    }

    const b = readBounds();
    if( !b ) {
      utils.log('侧栏：无法获取有效窗口边界，跳过伸展');
      return;
    }
    baseContentBounds = { x: b.x, y: b.y, width: b.width, height: b.height };

    if( mode === 'bottom' ) {
      // 向下伸：顶边和宽度不动，高度增加，工具栏在底部
      mainWindow.setContentBounds({
        x: b.x, y: b.y,
        width: b.width, height: b.height + BOTTOM_H
      });
      sidebarMode = 'bottom';
      utils.log(`侧栏：展开到底部，窗口下扩 ${BOTTOM_H}px`);
    } else {
      // 向左伸：右边不动，左边界左移、宽度增加，工具栏在左侧
      mainWindow.setContentBounds({
        x: b.x - SIDEBAR_W, y: b.y,
        width: b.width + SIDEBAR_W, height: b.height
      });
      sidebarMode = 'left';
      utils.log(`侧栏：展开到左侧，窗口左扩 ${SIDEBAR_W}px`);
    }
  });
  // mainWindow在default/mini尺寸间切换时同时移动selectPartWindow
  ipc.on('main-window-resized', (ev, pos, size) => {
    if( selectPartWindow.isVisible() ) {
      showSelectPartWindow();
    }
    if( configWindow.isVisible() ) {
      showConfigWindow();
    }
  });
  // 用户设置proxy时更新session代理
  ipc.on('set-proxy', () => {
    setProxy(true);
  });
}

// 更新webview代理设置
function setProxy(isUpdate) {
  var proxy = utils.config.get('proxy');
  // 如果是用户手动设置代理，那么要允许用户通过设置空白代理来删除代理，反之当初始化时忽略空白代理
  if( proxy == '' && !isUpdate ) {
    return false;
  }
  utils.log(`代理：设置代理 ${proxy}, isUpdate：${!!isUpdate}`);
  if( mainWindow ) {
    mainWindow.webContents.session.setProxy({
      proxyRules: proxy
    }, () => {
      if( isUpdate ) {
        dialog.showMessageBox({
          message: '设置代理成功'
        });
      }
      utils.log('代理：设置成功');
    });
  }
}

function init() {
  utils.log(`主线程：初始化；Platform：${process.platform}`, null, true);
  initGlobalShortcut();
  initMenu();
  initMainWindow();
  initSelectPartWindow();
  initConfigWindow();
  initSidebarWindow();
  initActionOnMessage();
  setProxy();
  initExchangeMessageForRenderers();
  utils.log('主线程：初始化流程结束');
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.on('ready', init);

app.on('activate', () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if( mainWindow === null ) {
    openMainWindow();
  } else {
    mainWindow.show();
  }
});

app.on('window-all-closed', () => {
  utils.log('主线程：所有窗口关闭');
  if( platform != 'darwin' ) {
    utils.log('主线程：非OSX平台，程序即将退出');
    app.quit();
  }
});

// 菜单
function initMenu() {
  utils.log('菜单：初始化');
  // 本来我们是不需要菜单的，但是因为mac上app必须有菜单，所以只在mac上做一下
  var template = [{
      label: app.name,
      submenu: [
        { role: 'hide' },
        { role: 'hideothers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    }, {
      label: 'Shortcuts',
      submenu: [
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { role: 'selectall' },
        {
          label: 'Backward',
          accelerator: 'Esc',
          click() { mainWindow.webContents.send('press-esc'); }
        }, { 
          label: 'Volume+',
          accelerator: 'Up',
          click() { mainWindow.webContents.send('change-volume', 'up'); }
        }, {
          label: 'Volume-',
          accelerator: 'Down',
          click() { mainWindow.webContents.send('change-volume', 'down'); }
        }
      ]
    }, {
      label: 'Debug',
      submenu: [
        {
          label: 'Inspect Main Window',
          accelerator: 'CmdOrCtrl+1',
          click() { mainWindow.webContents.openDevTools(); }
        },
        {
          label: 'Inspect Select Part Window',
          accelerator: 'CmdOrCtrl+2',
          click() { selectPartWindow.webContents.openDevTools(); }
        },
        {
          label: 'Inspect Config Window',
          accelerator: 'CmdOrCtrl+3',
          click() { configWindow.webContents.openDevTools(); }
        },
        {
          label: 'Inspect Webview',
          accelerator: 'CmdOrCtrl+4',
          click() { mainWindow.webContents.send('openWebviewDevTools'); }
        }
      ]
    }, {
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' }
      ]
    }
  ];
  var menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  utils.log('菜单：初始化结束');
}

// 老板键
function bindGlobalShortcut(isUpdate) {
  utils.log(`老板键：开始注册，isUpdate: ${!!isUpdate}`);
  var shortcut = utils.config.get('hideShortcut');
  let bindRes = globalShortcut.register(shortcut, () => {
    if( mainWindow ) {
      if( mainWindow.isVisible() ) {
        mainWindow.hide();
        mainWindow.webContents.send('hide-hide-hide');
        selectPartWindow && selectPartWindow.isVisible() && selectPartWindow.hide();
        configWindow && configWindow.isVisible() && configWindow.hide();
        // 老板键隐藏时侧栏一并隐藏，否则会孤零零留在桌面上
        sidebarWindow && !sidebarWindow.isDestroyed() && sidebarWindow.hide();
      } else {
        mainWindow.showInactive();
      }
    } else {
      openMainWindow();
    }
  });
  if( !bindRes ) {
    utils.log(`老板键：注册失败，「${shortcut}」可能被其他程序占用`);
    // 启动时注册失败只记日志不打断使用；只有用户在设置页主动修改失败时才提示
    if( isUpdate ) {
      dialog.showErrorBox(`修改老板键失败，「${shortcut}」可能不能用作全局快捷键或已被其他程序占用`, '');
    }
    return false;
  } else if( isUpdate ) {
    // 通过设置页面修改快捷键成功时弹个窗提示修改成功
    dialog.showMessageBox({
      type: 'info',
      message: `修改成功，老板键已替换为「${shortcut}」`
    });
  }
  utils.log('老板键：注册成功');
}

function initGlobalShortcut() {
  ipc.on('update-hide-shortcut', (ev, args) => {
    globalShortcut.unregister(args);
    bindGlobalShortcut(true);
  });
  bindGlobalShortcut();
}
// ===== 独立侧栏窗口 =====
// 侧栏是一个独立的无边框窗口，贴在主窗口外侧（左或下），
// 它的尺寸不计入主窗口，网页区域完全不受影响。
var sidebarWindow = null;
var sidebarPinned = false;              // 固定后常驻
var sidebarMode = 'left';               // 'left' 竖排在主窗口左侧 | 'bottom' 横排在其下方
var SIDEBAR_LEFT_W = 38;
var SIDEBAR_BOTTOM_H = 36;
var sidebarHideTimer = null;

// 竖排时侧栏内容需要的最小高度（12 个按钮 + 2 条分隔线 + 内边距）。
// 主窗口比这个还矮时，侧栏窗口保持这个高度，否则末尾的按钮（固定/退出）
// 会被挤到窗口外，点不到——这正是「关闭按钮偶尔没反应」的原因
var SIDEBAR_MIN_H = 260;

function createSidebarWindow() {
  const workArea = electron.screen.getPrimaryDisplay().workAreaSize;
  sidebarWindow = new electron.BrowserWindow({
    width: SIDEBAR_LEFT_W,
    height: SIDEBAR_MIN_H,
    frame: false,
    show: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    transparent: true,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: true,
      enableRemoteModule: true
    }
  });
  sidebarWindow.loadURL('file://' + __dirname + '/sidebar.html');
  sidebarWindow.setAlwaysOnTop(true, 'torn-off-menu');
  // 应用与主窗口相同的透明度设置
  const opacity = Number(utils.config.get('opacity'));
  if( opacity < 1 ) {
    try { sidebarWindow.setOpacity(opacity); } catch(e) {}
  }
  // 侧栏失去焦点时不自动隐藏（固定模式下要常驻）
  sidebarWindow.on('blur', () => {
    if( !sidebarPinned ) scheduleHideSidebar();
  });
  sidebarWindow.on('closed', () => {
    sidebarWindow = null;
  });
}

function initSidebarWindow() {
  createSidebarWindow();

  // 侧栏里的按钮点击 → 转发给主窗口处理
  ipc.on('sidebar-action', (ev, action) => {
    if( !mainWindow || mainWindow.isDestroyed() ) return;
    mainWindow.webContents.send('sidebar-action', action);
    // 非固定模式下，点击动作后收起侧栏
    if( !sidebarPinned && action !== 'about' && action !== 'config' ) {
      scheduleHideSidebar();
    }
  });

  // 侧栏倍速选择
  ipc.on('sidebar-set-speed', (ev, speed) => {
    if( mainWindow && !mainWindow.isDestroyed() ) {
      mainWindow.webContents.send('sidebar-set-speed', speed);
    }
  });

  // 固定/解锁
  ipc.on('sidebar-pin', (ev, pinned) => {
    sidebarPinned = !!pinned;
    utils.log(`侧栏：${sidebarPinned ? '已固定常驻' : '已解锁'}`);
    if( sidebarPinned ) {
      showSidebar();
    }
  });

  // 主窗口请求显示/隐藏侧栏
  ipc.on('sidebar-toggle', (ev, show) => {
    if( show ) showSidebar(); else if( !sidebarPinned ) scheduleHideSidebar();
  });

  // 主窗口被隐藏/最小化时立即收起侧栏（不走延迟，避免残留）
  ipc.on('sidebar-hide-now', () => {
    clearTimeout(sidebarHideTimer);
    if( sidebarWindow && !sidebarWindow.isDestroyed() && !sidebarPinned ) {
      sidebarWindow.hide();
    }
  });

  // 主窗口切换侧栏模式（left / bottom）
  ipc.on('sidebar-mode-changed', (ev, mode) => {
    applySidebarMode(mode);
  });

  // 主窗口推送状态（按钮禁用态、倍速等）
  ipc.on('sidebar-state', (ev, state) => {
    if( sidebarWindow && !sidebarWindow.isDestroyed() ) {
      sidebarWindow.webContents.send('sidebar-state', state);
    }
  });

  // 主窗口尺寸/位置变化时重新贴合
  ipc.on('sidebar-reposition', () => {
    if( sidebarWindow && sidebarWindow.isVisible() ) {
      positionSidebar();
    }
  });
}

// 计算并设置侧栏窗口位置：紧贴主窗口外侧
function positionSidebar() {
  if( !sidebarWindow || sidebarWindow.isDestroyed() || !mainWindow || mainWindow.isDestroyed() ) return;
  const b = mainWindow.getBounds();
  const display = electron.screen.getDisplayMatching(b);
  const wa = display.workArea;

  let target;
  if( sidebarMode === 'bottom' ) {
    // 贴在主窗口正下方
    target = {
      x: b.x,
      y: b.y + b.height,
      width: b.width,
      height: SIDEBAR_BOTTOM_H
    };
  } else {
    // 贴在主窗口左侧。主窗口左边没空间时改到右侧
    let x = b.x - SIDEBAR_LEFT_W;
    if( x < wa.x ) {
      x = b.x + b.width;   // 左侧放不下就贴右边
    }
    // 高度取「主窗口高度」与「按钮所需最小高度」的较大值，
    // 但不超过屏幕可用高度；主窗口很矮时侧栏会比窗口长，保证按钮都点得到
    const height = Math.min(Math.max(b.height, SIDEBAR_MIN_H), wa.height);
    // 超出主窗口的部分向上下均分，但保证不越过屏幕
    let y = b.y;
    if( height > b.height ) {
      y = Math.max(wa.y, b.y - Math.floor((height - b.height) / 2));
      if( y + height > wa.y + wa.height ) {
        y = wa.y + wa.height - height;
      }
    }
    target = {
      x: x,
      y: y,
      width: SIDEBAR_LEFT_W,
      height: height
    };
  }

  // 侧栏窗口创建时是 resizable:false，Windows 下 setBounds 会忽略尺寸变化。
  // 每次定位时临时放开 resizable，设置完再锁回去
  try { sidebarWindow.setResizable(true); } catch(e) {}
  sidebarWindow.setBounds(target);
  try { sidebarWindow.setResizable(false); } catch(e) {}
}

function showSidebar() {
  // 主窗口不可见（老板键隐藏 / 最小化）时绝不显示侧栏。
  // 渲染进程的鼠标检测已经拦过一层，这里再兜一道底：
  // 窗口隐藏后它的坐标不变，任何基于坐标的调用都可能误触发
  if( !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized() ) {
    return;
  }
  if( !sidebarWindow || sidebarWindow.isDestroyed() ) createSidebarWindow();
  clearTimeout(sidebarHideTimer);
  positionSidebar();
  sidebarWindow.showInactive();
}

function hideSidebar() {
  if( !sidebarWindow || sidebarWindow.isDestroyed() ) return;
  if( sidebarPinned ) return;   // 固定时不隐藏
  // 鼠标此刻还停在侧栏窗口上 → 说明用户正在操作，不要隐藏，稍后再试
  try {
    const pt = electron.screen.getCursorScreenPoint();
    const sb = sidebarWindow.getBounds();
    if( pt.x >= sb.x && pt.x <= sb.x + sb.width &&
        pt.y >= sb.y && pt.y <= sb.y + sb.height ) {
      scheduleHideSidebar(600);
      return;
    }
  } catch(e) {}
  sidebarWindow.hide();
}

function scheduleHideSidebar(delay) {
  clearTimeout(sidebarHideTimer);
  // 默认给 1.5 秒缓冲：鼠标从主窗口边缘移到侧栏按钮上需要时间，
  // 太快收起会导致根本点不到按钮
  sidebarHideTimer = setTimeout(() => {
    hideSidebar();
  }, delay || 1500);
}

// 供渲染进程设置侧栏模式（left / bottom）
function applySidebarMode(mode) {
  if( mode !== 'left' && mode !== 'bottom' ) return;
  if( sidebarMode === mode ) return;
  sidebarMode = mode;
  if( sidebarWindow && !sidebarWindow.isDestroyed() ) {
    sidebarWindow.webContents.send('sidebar-mode', mode);
  }
  utils.log(`侧栏：模式切换为 ${mode}`);
  // 两种模式的窗口尺寸差异很大（38×高 vs 宽×36），
  // resizable:false 会让 setBounds 忽略尺寸变化，临时放开再设置
  if( sidebarWindow && !sidebarWindow.isDestroyed() && sidebarWindow.isVisible() ) {
    try { sidebarWindow.setResizable(true); } catch(e) {}
    positionSidebar();
    setTimeout(() => {
      if( sidebarWindow && !sidebarWindow.isDestroyed() ) {
        try { sidebarWindow.setResizable(false); } catch(e) {}
      }
    }, 300);
  }
}
