const ipc = require('electron').ipcRenderer;

// ===== 透明度应用 =====
// 窗口级 setOpacity 对 GPU 加速的视频层无效（视频页上完全看不出变化），
// 所以由宿主通知过来，在网页内部套一层 CSS opacity 让内容整体透明。
// 用 <html> 上的类 + 内联样式，避免和B站自己的样式打架
let opacityStyleEl = null;
function applyPageOpacity(opacity) {
  const v = Number(opacity);
  if( !(v >= 0.1 && v <= 1) ) return;
  if( v >= 1 ) {
    // 完全不透明：清掉样式
    if( opacityStyleEl ) {
      opacityStyleEl.textContent = '';
    }
    return;
  }
  if( !opacityStyleEl ) {
    opacityStyleEl = document.createElement('style');
    opacityStyleEl.id = 'bilimini-opacity-style';
    (document.head || document.documentElement).appendChild(opacityStyleEl);
  }
  // html 整体半透明 + 视频元素单独再设一次。
  // 视频是 GPU 合成层，父元素的 opacity 在部分显卡/驱动下不一定会传递过去，
  // 所以对 video 也显式设一遍，确保播放中调整透明度能立即可见
  opacityStyleEl.textContent =
    `html { opacity: ${v} !important; }\n` +
    `video { opacity: ${v} !important; }`;
}
// 宿主通过 webview.send 发来透明度
ipc.on('apply-opacity', (ev, opacity) => {
  applyPageOpacity(opacity);
});

window.addEventListener('DOMContentLoaded', function() {
  // ===== 倍速控制（所有页面都注册监听，宿主会按页面类型决定是否启用） =====
  // 宿主顶栏选倍速后发 set-speed 过来，直接设 video.playbackRate。
  // 相比模拟点击 B 站原生倍速菜单，这种方式不依赖播放器 UI 结构，改版也不受影响。
  let desiredRate = 1;
  let lastSelfSet = 0;
  let enforceUntil = 0;
  const applyRate = () => {
    const v = document.querySelector('video');
    if( !v ) return;
    if( Math.abs(v.playbackRate - desiredRate) > 0.01 ) {
      lastSelfSet = Date.now();
      v.playbackRate = desiredRate;
    }
  };
  ipc.on('set-speed', (ev, s) => {
    if( typeof s !== 'number' || !(s > 0) ) return;
    desiredRate = s;
    // 播放器初始化时可能用自己的记忆倍速覆盖回来，开一段保护窗口强制以宿主的值为准
    enforceUntil = Date.now() + 5000;
    applyRate();
    [600, 1500, 3000].forEach(t => setTimeout(applyRate, t));
  });
  // 换P、切清晰度、自动跳下一集都会重建 video 元素，
  // loadedmetadata 事件不冒泡，用捕获方式在 document 上统一接住
  document.addEventListener('loadedmetadata', () => {
    enforceUntil = Math.max(enforceUntil, Date.now() + 2000);
    applyRate();
  }, true);
  // ratechange 双向同步：
  // - 保护窗口内（刚设置完/刚重建完），B站的覆盖会被改回 desiredRate
  // - 窗口之外的变化视为用户在 B 站原生菜单里手动改的，报给宿主刷新按钮显示
  document.addEventListener('ratechange', () => {
    const v = document.querySelector('video');
    if( !v ) return;
    if( Date.now() - lastSelfSet < 150 ) return;
    if( Date.now() < enforceUntil ) {
      applyRate();
      return;
    }
    if( Math.abs(v.playbackRate - desiredRate) > 0.01 ) {
      desiredRate = v.playbackRate;
      ipc.sendToHost('speed-changed', v.playbackRate);
    }
  }, true);

  // 普通视频页：自动最大化播放器
  if( window.location.href.indexOf('video/av') > -1 || 
      window.location.href.indexOf('video/BV') > -1 ||
      window.location.href.indexOf('html5player.html') > -1 ||
      window.location.href.indexOf('bangumi/play/') > -1 ) {
    // 进入网页全屏前先把页面遮住（黑底），等全屏布局就位后再显示。
    // 否则用户会先看到普通布局的播放页，再突然跳成全屏，视觉上就是闪一下
    const hideStyle = document.createElement('style');
    hideStyle.textContent = 'html.bilimini-player-pending{background:#000 !important;}' +
                            'html.bilimini-player-pending body{opacity:0 !important;}';
    document.head.appendChild(hideStyle);
    document.documentElement.classList.add('bilimini-player-pending');

    // 隐藏B站页面自带的白色固定页头（bili-header__bar，64px高）
    // 网页全屏模式下播放器会盖住它，但退出全屏/播放器重建后它会重新露出来，
    // 用户会误以为是程序的顶栏没隐藏「变成白色」；藏起来一劳永逸。
    // 同时把页面底色改成黑色：窗口比例与视频不一致时，遮幅区域显示为黑色
    // （B站默认页面底色是浅灰 rgb(241,242,243)，透出来发白）
    const pageStyle = document.createElement('style');
    pageStyle.textContent = '[class*="bili-header"] { display: none !important; }' +
                            'body { background: #000 !important; }';
    document.head.appendChild(pageStyle);

    // 读取视频真实宽高比并上报；metadata 还没加载好时等 loadedmetadata
    // 定义在 revealPlayer 之前，避免 const 的暂时性死区问题
    let ratioReported = false;
    const reportVideoRatio = () => {
      if( ratioReported ) return;
      const video = document.querySelector('video');
      if( !video ) {
        setTimeout(reportVideoRatio, 200);
        return;
      }
      const send = () => {
        if( ratioReported ) return;
        if( !video.videoWidth || !video.videoHeight ) return;
        ratioReported = true;
        ipc.sendToHost('video-ratio', {
          width: video.videoWidth,
          height: video.videoHeight
        });
      };
      if( video.readyState >= 1 && video.videoWidth ) {
        send();
      } else {
        video.addEventListener('loadedmetadata', send, { once: true });
        setTimeout(send, 1500);
      }
    };

    let playerRevealed = false;
    const revealPlayer = () => {
      if( playerRevealed ) return;
      playerRevealed = true;
      clearTimeout(revealTimeout);
      document.documentElement.classList.remove('bilimini-player-pending');
      // 把视频画面比例报给宿主，用来决定窗口该用横版还是竖版
      reportVideoRatio();
      // 通知宿主窗口（index.js）撤掉 loading 遮罩
      // webview 里必须用 sendToHost，普通的 ipc.send 是发给主进程的，宿主页面收不到
      ipc.sendToHost('player-webscreen-ready');
    };
    // 兜底：广告页、加载失败等情况下播放器可能起不来，别让页面一直黑着
    const revealTimeout = setTimeout(revealPlayer, 4500);

    let playerInitCheck = setInterval(() => {
      let wideScreenButton;
      // 新版播放器（bpx）的网页全屏按钮是 bpx-player-ctrl-web
      // 旧版播放器则是 bilibili-player-iconfont-web-fullscreen / squirtle-video-pagefullscreen
      if( wideScreenButton = document.querySelector(
        '[class*="bpx-player-ctrl-web"],[class*="bilibili-player-iconfont-web-fullscreen"],[class*="squirtle-video-pagefullscreen"]'
      ) ) {
        // 如果播放器已经处于网页全屏状态，就不要重复点击把它退出了
        if( !wideScreenButton.classList.contains('bpx-state-entered') &&
            !document.body.classList.contains('webscreen-fix') ) {
          wideScreenButton.click();
        }
        // 隐藏全屏播放器（在某些情况下会出现）的滚动条
        document.body.style.overflow = 'hidden';
        // 用户拖动窗口改变大小时，让播放器重新计算一次布局，
        // 否则视频可能保持旧尺寸、周围留出空白
        let resizeTimer;
        window.addEventListener('resize', () => {
          clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            // 播放器内部有自己监听 resize，浏览器本身已经派发过一次；
            // 这里补一次对容器高度的重新赋值，强制按新窗口尺寸重排
            const player = document.querySelector('.bpx-player-container');
            if( player ) {
              player.style.height = player.style.height;
            }
            // 拖窗口也可能让播放器退出网页全屏，退出了就点回来
            const btn = document.querySelector(
              '[class*="bpx-player-ctrl-web"],[class*="bilibili-player-iconfont-web-fullscreen"],[class*="squirtle-video-pagefullscreen"]'
            );
            if( btn ) {
              const stillOn = btn.classList.contains('bpx-state-entered') ||
                              document.body.classList.contains('webscreen-fix');
              if( !stillOn ) {
                btn.click();
                document.body.style.overflow = 'hidden';
              }
            }
          }, 250);
        });
        // 等全屏布局生效后再把页面显示出来，避免看到中间态
        setTimeout(revealPlayer, 120);
        // 从app层面把 上、下 按键传进来，方便播放器控制音量
        ipc.on('change-volume', (ev, arg) => {
          let event = new KeyboardEvent('keydown', {
            bubbles: true
          });
          // 傻逼玩意儿which和keycode因为deprecated变成只读了，替代的属性又还没通用，搞条毛？
          Object.defineProperties(event, {
            keyCode: { writeable: true, value: arg == 'up' ? 38 : 40 }
          });
          // 新版播放器的音量按钮是 bpx-player-ctrl-volume，旧版是 bilibili-player-iconfont-volume-max
          let volume = document.querySelector('.bilibili-player-iconfont-volume-max') ||
                       document.querySelector('.bpx-player-ctrl-volume');
          volume && volume.dispatchEvent(event);
        });
        // 用户按了老板键，停止播放视频
        ipc.on('hide-hide-hide', () => {
          const video = document.querySelector('video');
          // 只有当视频处在播放状态时才暂停，如果本来就暂停了就别动了
          if (video && !video.paused) {
            video.pause();
          }
        });
        // 宿主改了窗口尺寸后，B 站播放器可能重排并退出网页全屏，
        // 这里收到通知就检查一次，退出了就重新点回来
        ipc.on('recheck-webscreen', () => {
          const btn = document.querySelector(
            '[class*="bpx-player-ctrl-web"],[class*="bilibili-player-iconfont-web-fullscreen"],[class*="squirtle-video-pagefullscreen"]'
          );
          if( !btn ) return;
          const stillOn = btn.classList.contains('bpx-state-entered') ||
                          document.body.classList.contains('webscreen-fix');
          if( !stillOn ) {
            btn.click();
            document.body.style.overflow = 'hidden';
          }
        });
        clearInterval(playerInitCheck);
      } else if( ++checkCount > 200 ) {
        clearInterval(playerInitCheck);
      }
    }, 50), checkCount = 0;
  }

  // 番剧页：获取播放器iframe地址并转跳
  else if( /anime\/\d+\/play/.test(window.location.href) ) {
    var playerInitCheck = setInterval(() => {
      let ifr;
      if( ifr = document.querySelector('iframe') ) {
        if( ifr.src.indexOf('iframemessage.html') == -1 ) {
          window.location.href = ifr.src;
          clearInterval(playerInitCheck);
        }
      } else if( ++checkCount > 400 ) {
        clearInterval(playerInitCheck);
      }
    }, 50), checkCount = 0;
  }

  // 个人空间页：移动版只有「动态 / 视频」两个 tab，收藏夹没有入口
  // 这里补一个「收藏」tab，并在当前页面内渲染收藏内容
  // 不跳转桌面版 space.bilibili.com/favlist，否则窗口会被撑大、排版也和主页不一致
  else if( /\/\/m\.bilibili\.com\/space\/(\d+)/.test(window.location.href) ) {
    const uid = /\/\/m\.bilibili\.com\/space\/(\d+)/.exec(window.location.href)[1];
    let spaceInitCount = 0;
    const spaceInitCheck = setInterval(() => {
      const tabs = document.querySelector('.m-space .tabs');
      const videoItem = document.querySelector('.video-item-space');
      // tab 栏和视频项都要就位，克隆视频项才能保证排版和主页「视频」列表完全一致
      if( !tabs || !videoItem ) {
        if( ++spaceInitCount > 200 ) {
          clearInterval(spaceInitCheck);
        }
        return;
      }
      clearInterval(spaceInitCheck);
      if( tabs.querySelector('.bilimini-fav-tab') ) {
        return;
      }
      // 记录原始 tab 和列表，离开收藏 tab 时用于还原
      const originalItems = [...tabs.querySelectorAll('span')];
      const listNode = document.querySelector('.m-space .list');
      const listBackup = listNode.innerHTML;
      let favTabOn = false;

      // B 站的白色背景等样式挂在使用 scoped 属性的选择器上（如 .archive-list[data-v-0bc25d57]），
      // 手动 createElement 出来的元素没有这些属性，样式就不生效（表现为背景透明、看字不清）。
      // 这里记录原生 .archive-list 上的 data-v-* 属性，创建新容器时照抄过去
      const nativeArchive = document.querySelector('.m-space .list .archive-list');
      const scopedAttrs = nativeArchive
        ? [...nativeArchive.attributes].filter(a => /^data-v-/.test(a.name)).map(a => a.name)
        : [];
      // 创建一个带 scoped 属性、样式与原生一致的列表容器
      const createArchiveList = () => {
        const el = document.createElement('div');
        el.className = 'archive-list';
        scopedAttrs.forEach(name => el.setAttribute(name, ''));
        return el;
      };

      const tab = document.createElement('span');
      tab.className = 'bilimini-fav-tab';
      tab.textContent = '收藏';
      // 沿用动态/视频 tab 的实际排版（inline-block + 右外边距）
      const ref = originalItems[0];
      const cs = getComputedStyle(ref);
      tab.style.cssText = `display:inline-block;font-size:${cs.fontSize};line-height:${cs.lineHeight};` +
                          `color:${cs.color};margin:${cs.margin};cursor:pointer;`;
      tabs.appendChild(tab);

      // 把收藏 tab 切为选中态，同时取消动态/视频的选中态
      // 记录原始的选中项，还原时用
      const originalOn = originalItems.filter(s => s.classList.contains('on'));
      const activeColor = originalOn.length ? getComputedStyle(originalOn[0]).color : cs.color;
      const setOn = (on) => {
        if( on ) {
          originalItems.forEach(s => s.classList.remove('on'));
          tab.classList.add('on');
          tab.style.color = activeColor;
        } else {
          tab.classList.remove('on');
          tab.style.color = cs.color;
        }
      };

      // 时长格式：不足 1 小时显示 mm:ss，超过 1 小时显示 h:mm:ss
      const fmtDuration = (s) => {
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
        const pad = n => (n < 10 ? '0' : '') + n;
        return h ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
      };
      const fmtCount = (n) => n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n);

      // 替换克隆节点的封面。封面在 <picture> 里，source[srcset] 优先级高于 img[src]，两个都要换
      const setCover = (node, url) => {
        const cover = (url || '').replace(/^http:/, 'https:');
        const picture = node.querySelector('.cover picture');
        if( !picture ) return;
        picture.querySelectorAll('source').forEach(src => src.setAttribute('srcset', cover));
        const img = picture.querySelector('img');
        if( img ) {
          img.src = cover;
          img.removeAttribute('data-onload');
          img.removeAttribute('data-onerror');
        }
      };
      const setTitle = (node, text) => {
        const title = node.querySelector('.title');
        if( title ) title.textContent = text;
      };
      const setPlayCount = (node, count) => {
        const view = node.querySelector('.state .view');
        if( !view ) return;
        const icon = view.querySelector('svg');
        view.innerHTML = '';
        if( icon ) view.appendChild(icon);
        view.appendChild(document.createTextNode(' ' + fmtCount(count)));
      };

      // 用收藏夹数据克隆「视频」列表项的 DOM，保证和主页排版一致
      const renderFavList = (medias) => {
        const wrapper = createArchiveList();
        medias.forEach(media => {
          const node = videoItem.cloneNode(true);
          const videoHref = `https://m.bilibili.com/video/${media.bvid}`;
          node.setAttribute('universallink', videoHref);
          // 关键：必须移除 schema 属性。它是 bilibili:// 唤起协议，
          // m-open-app 组件的 shadow DOM 会读它去拉起 App，
          // 桌面端没有对应程序，会弹出 Windows 的「获取打开此链接的应用」对话框
          node.removeAttribute('schema');
          // m-open-app 是带 shadow DOM 的自定义元素，点击行为依赖其内部实现，
          // 克隆出来的节点不会自动响应，所以这里自己接管点击跳转。
          // 注意不能用 window.location.href 直接跳：那会触发 webview 的 will-navigate，
          // 宿主会把它当成一条新的主导航写进历史栈，导致「后退」时栈结构错乱、
          // 退回首页而不是收藏夹所在的空间页。改为发 IPC 让宿主走统一的 _history.go 路由
          node.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            ipc.sendToHost('open-video', videoHref);
          }, true);
          setCover(node, media.cover);
          const duration = node.querySelector('.duration');
          if( duration ) duration.textContent = fmtDuration(media.duration);
          setTitle(node, media.title);
          if( media.cnt_info ) setPlayCount(node, media.cnt_info.play);
          wrapper.appendChild(node);
        });
        return wrapper;
      };

      // 收藏夹列表：同样复用视频项的 DOM，封面用该收藏夹第一个视频的封面，
      // 标题位上显示收藏夹名称，播放量位上显示视频数
      const renderFolderList = (folders) => {
        const wrapper = createArchiveList();
        folders.forEach(folder => {
          const node = videoItem.cloneNode(true);
          node.classList.add('bilimini-fav-folder');
          setCover(node, folder.cover);
          // 收藏夹没有时长，把时长角标藏掉
          const duration = node.querySelector('.duration');
          if( duration ) duration.style.display = 'none';
          setTitle(node, folder.title);
          // 播放量图标换成「视频数」更直观，这里直接写文字
          const view = node.querySelector('.state .view');
          if( view ) {
            const icon = view.querySelector('svg');
            view.innerHTML = '';
            if( icon ) view.appendChild(icon);
            view.appendChild(document.createTextNode(' ' + folder.media_count + ' 个视频'));
          }
          node.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openFolder(folder);
          }, true);
          wrapper.appendChild(node);
        });
        return wrapper;
      };

      // 收藏夹内的二级视图顶部，加一个「返回收藏夹」的面包屑
      const renderFolderHeader = (folder) => {
        const header = document.createElement('div');
        // 同时带 archive-list 类，直接复用页面对该类的白底样式，
        // 保证和下面的列表同色、并随窗口透明度一起变化
        header.className = 'bilimini-fav-header archive-list';
        scopedAttrs.forEach(name => header.setAttribute(name, ''));
        header.style.cssText = 'display:flex;align-items:center;padding:10px 12px;font-size:13px;color:#757575;';
        const back = document.createElement('span');
        back.className = 'bilimini-fav-back';
        back.textContent = '‹ 收藏夹';
        back.style.cssText = 'cursor:pointer;color:#fb7299;margin-right:8px;';
        back.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          showFolders();
        });
        const name = document.createElement('span');
        name.className = 'bilimini-fav-folder-name';
        name.textContent = folder.title;
        name.style.cssText = 'color:#212121;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        const count = document.createElement('span');
        count.textContent = `${folder.media_count} 个视频`;
        count.style.cssText = 'margin-left:auto;flex-shrink:0;';
        header.appendChild(back);
        header.appendChild(name);
        header.appendChild(count);
        return header;
      };

      const setLoading = (text) => {
        listNode.innerHTML = `<div class="bilimini-fav-loading" style="padding:24px 12px;text-align:center;color:#999;font-size:13px;">${text}</div>`;
      };

      // 二级视图：某个收藏夹里的视频
      const openFolder = async (folder) => {
        setLoading('加载中…');
        try {
          const res = await fetch(
            `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${folder.id}&pn=1&ps=20&platform=web`,
            { credentials: 'include' }
          ).then(r => r.json());
          const medias = (res.data && res.data.medias) || [];
          listNode.innerHTML = '';
          listNode.appendChild(renderFolderHeader(folder));
          if( !medias.length ) {
            const empty = document.createElement('div');
            empty.style.cssText = 'padding:24px 12px;text-align:center;color:#999;font-size:13px;';
            empty.textContent = '这个收藏夹还是空的';
            listNode.appendChild(empty);
            return;
          }
          listNode.appendChild(renderFavList(medias));
        } catch(err) {
          setLoading('收藏夹加载失败');
        }
      };

      // 一级视图：收藏夹列表
      const showFolders = async () => {
        setLoading('加载中…');
        try {
          const res = await fetch(
            `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${uid}`,
            { credentials: 'include' }
          ).then(r => r.json());
          const folders = (res.data && res.data.list) || [];
          if( !folders.length ) {
            setLoading('没有找到收藏夹');
            return;
          }
          // 收藏夹本身没有封面字段，取每个收藏夹第一条视频的封面，并发请求
          const withCovers = await Promise.all(folders.map(async folder => {
            try {
              const m = await fetch(
                `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${folder.id}&pn=1&ps=1&platform=web`,
                { credentials: 'include' }
              ).then(r => r.json());
              const first = m.data && m.data.medias && m.data.medias[0];
              return Object.assign({}, folder, { cover: first ? first.cover : '' });
            } catch(e) {
              return Object.assign({}, folder, { cover: '' });
            }
          }));
          listNode.innerHTML = '';
          listNode.appendChild(renderFolderList(withCovers));
        } catch(err) {
          setLoading('收藏夹加载失败');
        }
      };

      const showFav = () => {
        // 每次点收藏 tab 都回到收藏夹列表（一级视图）
        if( !favTabOn ) {
          favTabOn = true;
          setOn(true);
        }
        // 关键：在发请求前先把列表清空成「加载中」。
        // 否则请求返回前的这段时间里，列表里还是「视频」tab 的原有卡片，
        // 用户手快点到下面就会误触视频卡片跳到播放页（表现为「点几次才能进收藏夹」）
        setLoading('加载中…');
        showFolders();
      };

      const hideFav = () => {
        if( !favTabOn ) return;
        favTabOn = false;
        setOn(false);
        // 恢复原来选中项的高亮
        originalOn.forEach(s => s.classList.add('on'));
        // 不用 innerHTML 回填备份：备份里是 B 站原始的 m-open-app 卡片
        // （带 schema="bilibili://..."），回填后这些卡片会重新走 B 站的 App 唤起逻辑，
        // 点击时可能跳转或弹窗。B 站自己的 tab 点击会重新渲染列表，这里只需清空占位
        listNode.innerHTML = '';
      };

      tab.addEventListener('click', showFav);
      // 点回原来的「动态 / 视频」时还原列表
      originalItems.forEach(item => item.addEventListener('click', hideFav));
    }, 100);
  }

  // 首页：支持「刷新主页」换一批推荐
  // B 站移动版首页的推荐是服务端直出且对同一用户固定返回的，单纯 reload 拿不到新内容，
  // 只有带递增 fresh_idx 的推荐接口才会每次返回不同的视频，所以这里直接用接口数据替换列表
  // 注意必须限定 m.bilibili.com：t.bilibili.com 的 pathname 也是 '/'，
  // 不加域名判断会抢先命中，导致后面的动态页适配分支永远走不到
  else if( window.location.hostname === 'm.bilibili.com' &&
           (window.location.pathname == '/' || /\/index\.html$/.test(window.location.pathname)) ) {
    const RECOMMEND_API = 'https://api.bilibili.com/x/web-interface/index/top/feed/rcmd';
    let freshIdx = 1;
    let refreshing = false;

    const fmtCount = (n) => n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n);
    const fmtDuration = (s) => {
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      const pad = n => (n < 10 ? '0' : '') + n;
      return h ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
    };

    // 用接口数据重填首页卡片，DOM 结构完全克隆现有卡片以保证样式一致
    // 首页结构是 .video-list > .card-box > a.v-card × N，所以卡片模板取 a.v-card，
    // 生成的新卡片仍然放回同一个 .card-box 里
    const applyRecommend = (items) => {
      const list = document.querySelector('.m-home .video-list') ||
                   document.querySelector('.video-list');
      if( !list ) return false;
      const cardBox = list.querySelector('.card-box');
      const cardTemplate = list.querySelector('a.v-card');
      if( !cardBox || !cardTemplate ) return false;
      const fragment = document.createDocumentFragment();
      items.forEach(item => {
        if( !item.bvid ) return;
        const node = cardTemplate.cloneNode(true);
        const href = `https://m.bilibili.com/video/${item.bvid}`;
        node.setAttribute('href', `/video/${item.bvid}`);
        // 克隆出来的节点点击行为不一定还绑在 Vue 上，这里自己接管跳转
        node.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          window.location.href = href;
        }, true);
        // 封面：picture 的 source[srcset] 优先级高于 img[src]，两个都要换
        const picture = node.querySelector('picture');
        if( picture ) {
          const cover = (item.pic || '').replace(/^http:/, 'https:');
          picture.querySelectorAll('source').forEach(src => src.setAttribute('srcset', cover));
          const img = picture.querySelector('img');
          if( img ) {
            img.src = cover;
            img.alt = item.title || '';
            img.removeAttribute('onload');
            img.removeAttribute('onerror');
          }
        }
        const title = node.querySelector('.v-card__title, h3, .title');
        if( title ) title.textContent = item.title || '';
        // 播放量/弹幕数：两个 stats-item 依次是播放和弹幕
        // 每个 stats-item 内部是「svg 图标 + 若干文本/数字节点」，数值可能被拆成多个节点，
        // 所以直接清掉除 svg 外的所有内容再写入新值，避免出现「262.4万 218.7万」这种串值
        const stats = node.querySelectorAll('.v-card__stats .stats-item');
        if( stats.length ) {
          const info = item.stat || {};
          const values = [info.view, info.danmaku];
          stats.forEach((stat, i) => {
            if( values[i] === undefined ) return;
            const icon = stat.querySelector('svg');
            stat.innerHTML = '';
            if( icon ) stat.appendChild(icon);
            stat.appendChild(document.createTextNode(' ' + fmtCount(values[i])));
          });
        }
        const duration = node.querySelector('.duration, .v-card__duration');
        if( duration && item.duration ) duration.textContent = fmtDuration(item.duration);
        fragment.appendChild(node);
      });
      cardBox.innerHTML = '';
      cardBox.appendChild(fragment);
      return true;
    };

    const refreshHome = async () => {
      if( refreshing ) return;
      refreshing = true;
      try {
        const url = `${RECOMMEND_API}?fresh_type=3&ps=12&fresh_idx=${freshIdx}` +
                    `&fresh_idx_1h=${freshIdx}&feed_version=V8&homepage_ver=1&brush=${freshIdx}`;
        freshIdx++;
        const res = await fetch(url, { credentials: 'include' }).then(r => r.json());
        const items = (res.data && res.data.item) || [];
        if( !items.length ) {
          // 接口没给数据就退回普通刷新，至少让页面重新加载一次
          window.location.reload();
          return;
        }
        if( !applyRecommend(items) ) {
          window.location.reload();
          return;
        }
        // 回到顶部，方便直接看第一批
        window.scrollTo(0, 0);
        ipc.sendToHost('home-refreshed');
      } catch(err) {
        window.location.reload();
      } finally {
        refreshing = false;
      }
    };

    ipc.on('refresh-home', refreshHome);
    // 调试标记：确认注入脚本在这个页面成功注册了刷新能力
    window.__biliminiHomeRefresh = true;
  }

  // 动态页重做样式
  // B 站已把 t.bilibili.com 统一为桌面版布局（移动 UA 也返回桌面页），
  // 桌面导航和左右两侧栏在 bilimini 的窄窗口里完全放不下（文档宽 1043px vs 窗口 495px），
  // 所以隐藏桌面导航和两侧栏，让中间的动态流铺满窗口
  // 另外B站给发布框、动态列表等写死了 min-width:632px / width:600px，
  // 用户手动缩小窗口后内容不会回流、右侧被裁掉，所以整棵树强制流式：
  // min-width:0 允许收缩，max-width:100% 保证任何元素都不超出父容器
  else if( window.location.href.includes('t.bilibili.com/?tab=8') ) {
    const style = document.createElement('style');
    style.innerHTML = '#internationalHeader { display: none !important; }' +
                      '.bili-dyn-home--member aside.left, .bili-dyn-home--member aside.right { display: none !important; }' +
                      '.bili-dyn-home--member main { width: 100% !important; max-width: none !important; min-width: 0 !important; padding: 0 8px !important; box-sizing: border-box !important; }' +
                      '.bili-dyn-home--member main * { min-width: 0 !important; max-width: 100% !important; }' +
                      '.bili-dyn-version-control { display: none !important; }' +
                      'body { overflow-x: hidden !important; }';
    document.head.appendChild(style)
  }

  // /blanc/:id才是真正的直播播放器所在页面
  // 它有时会作为iframe嵌入到直播间里，此时无法直接操作到播放器，所以转跳到实际播放器所在页面
  const liveId = /\/\/live\.bilibili\.com\/(\d+)/.exec(window.location.href);
  if ( liveId ) {
    window.location.href = `https://live.bilibili.com/blanc/${liveId[1]}?liteVersion=true`;
  }

  // 直播使用桌面版 HTML5 直播播放器
  else if ( /\/\/live\.bilibili\.com\/blanc\/\d+/.test(window.location.href) ) {
    let playerInitCheck = setInterval(() => {
      // 通过查询 HTML5 播放器 DIV 来判断页面加载
      if( document.querySelector('.bp-no-flash-tips') ) {
        // 切换 HTML5 播放器
        window.EmbedPlayer.loader();
      } else if( window.__PlayerInitialized ) {
        // 全屏播放器并隐藏聊天栏
        document.getElementsByTagName('body')[0].classList.add('player-full-win', 'hide-aside-area');
        // 隐藏聊天栏显示按钮
        let aside = document.getElementsByClassName('aside-area-toggle-btn')[0];
        aside.style.display = 'none';
        // 隐藏全屏播放器（在某些情况下会出现）的滚动条
        document.body.style.overflow = 'hidden';
        // 移除haruna
        const haruna = document.getElementById('my-dear-haruna-vm');
        haruna?.remove();
        clearInterval(playerInitCheck);
      } else if( ++checkCount > 1000 ) {
        clearInterval(playerInitCheck);
      }
    }, 100), checkCount = 0;
  }

  // 移除app广告
  function removeAppAd() {    appAdNode = document.querySelectorAll('[class*="OpenApp" i]');
    appAdNode.forEach((node) => {
      node.remove();
    });
  }
  removeAppAd();
});
