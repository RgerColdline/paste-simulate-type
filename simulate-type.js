// ==UserScript==
// @name         仿输入录入脚本
// @namespace    http://tampermonkey.net/
// @version      0.5.0
// @description  支持 UEditor/富文本编辑器，点编辑框→往面板粘贴→自动逐字录入
// @author       匿名
// @license      MIT
// @match        *://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    if (window.top !== window.self) return;

    var typing = false;
    var typeTimer = null;
    var typeSpeed = 80;
    var jitterRange = 30;
    var targetInput = null;
    var targetIsIframe = false;  // 目标是 iframe 内的编辑器

    // ====== 核心：识别各种输入目标 ======

    // 检查元素是不是可编辑的
    function isInputLike(el) {
        if (!el) return false;
        if (el.id === 'sim-textarea' || el.closest('#sim-panel')) return false;
        return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
               el.contentEditable === 'true' ||
               el.getAttribute('contenteditable') === 'true' ||
               el.tagName === 'IFRAME';
    }

    // 获取真正的可编辑元素（进入 iframe 内部）
    function getEditableTarget(el) {
        if (!el) return { el: null, iframe: false };

        // 普通输入框
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ||
            el.contentEditable === 'true' ||
            el.getAttribute('contenteditable') === 'true') {
            return { el: el, iframe: false };
        }

        // iframe：尝试进入内部找 contenteditable body
        if (el.tagName === 'IFRAME') {
            try {
                var doc = el.contentDocument;
                if (!doc) return { el: null, iframe: false };
                var body = doc.body;
                if (body && (body.contentEditable === 'true' ||
                    body.getAttribute('contenteditable') === 'true' ||
                    body.classList.contains('view'))) {
                    return { el: body, iframe: true, iframeEl: el };
                }
                // 查找内部任意 contenteditable 元素
                var ed = doc.querySelector('[contenteditable="true"], .view');
                if (ed) {
                    return { el: ed, iframe: true, iframeEl: el };
                }
            } catch (e) {}
        }

        return { el: null, iframe: false };
    }

    // 给编辑器 iframe 内部注入焦点监听
    function injectIntoIframe(iframe) {
        try {
            var doc = iframe.contentDocument;
            if (!doc || doc.__sim_injected) return;
            doc.__sim_injected = true;

            doc.addEventListener('focusin', function () {
                var result = getEditableTarget(iframe);
                if (result.el) {
                    targetInput = result.el;
                    targetIsIframe = result.iframe;
                    updateStatus('✅ 已锁定：编辑器');
                }
            });

            // 在 iframe 内也拦截粘贴（直接粘贴到编辑器时）
            doc.addEventListener('paste', function (e) {
                if (!interceptPaste || typing) return;
                var text = '';
                try {
                    text = (e.clipboardData || window.clipboardData).getData('text/plain');
                } catch (ex) {}
                if (!text) return;

                e.preventDefault();
                e.stopPropagation();

                var result = getEditableTarget(iframe);
                if (result.el) {
                    targetInput = result.el;
                    targetIsIframe = result.iframe;
                }
                typing = true;
                updateStatus('▶ 录入中... ' + text.length + ' 字');
                typeText(text);
            }, true);
        } catch (e) {}
    }

    // 扫描页面中的编辑器 iframe（UEditor 等）
    function scanEditorIframes() {
        var iframes = document.querySelectorAll('iframe');
        for (var i = 0; i < iframes.length; i++) {
            var ifr = iframes[i];
            var src = ifr.src || '';
            var id = ifr.id || '';
            // UEditor iframe: id 含 "ueditor" 或 src 含 "javascript:void"
            if (id.indexOf('ueditor') >= 0 || src.indexOf('javascript:void') >= 0 ||
                ifr.classList.contains('ans-editor-iframe')) {
                injectIntoIframe(ifr);
            }
        }
    }

    // 焦点事件：检测普通输入框
    document.addEventListener('focusin', function (e) {
        var el = e.target;
        if (el.id === 'sim-textarea' || el.closest('#sim-panel')) return;

        var result = getEditableTarget(el);
        if (result.el) {
            targetInput = result.el;
            targetIsIframe = result.iframe;
            var label = result.iframe ? '编辑器' : (el.name || el.placeholder || el.tagName);
            updateStatus('✅ 已锁定：' + label);
            return;
        }

        // 如果当前活跃元素是 iframe，尝试进入
        var active = document.activeElement;
        if (active && active.tagName === 'IFRAME') {
            injectIntoIframe(active);
            var r = getEditableTarget(active);
            if (r.el) {
                targetInput = r.el;
                targetIsIframe = r.iframe;
                updateStatus('✅ 已锁定：编辑器');
            }
        }
    });

    // 点击事件兜底：click 比 focusin 更可靠地捕获 iframe 点击
    document.addEventListener('click', function (e) {
        // 延迟检查，因为 iframe 的 focus 可能在 click 后才生效
        setTimeout(function () {
            var active = document.activeElement;
            if (active && active.tagName === 'IFRAME') {
                injectIntoIframe(active);
                var r = getEditableTarget(active);
                if (r.el && targetInput !== r.el) {
                    targetInput = r.el;
                    targetIsIframe = r.iframe;
                    updateStatus('✅ 已锁定：编辑器');
                }
            }
        }, 300);
    });

    // ====== 打字引擎 ======

    function keyOpts(ch) {
        var code;
        if (ch === ' ') code = 'Space';
        else if (ch === '\n') code = 'Enter';
        else if (ch === '\t') code = 'Tab';
        else code = 'Key' + ch.toUpperCase();

        var kc = ch.charCodeAt(0);
        return {
            key: ch, code: code, keyCode: kc, which: kc,
            charCode: kc, bubbles: true, cancelable: true, composed: true
        };
    }

    function fire(el, name, ch) {
        el.dispatchEvent(new KeyboardEvent(name, keyOpts(ch)));
    }

    function insertChar(el, ch) {
        // 普通 input/textarea
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
            var s = el.selectionStart, e = el.selectionEnd;
            el.value = el.value.substring(0, s) + ch + el.value.substring(e);
            var np = s + ch.length;
            el.setSelectionRange(np, np);
            return;
        }

        // contenteditable（包括 iframe 内的 body）
        var sel = targetIsIframe ? el.ownerDocument.getSelection() : window.getSelection();

        if (sel && sel.rangeCount) {
            var r = sel.getRangeAt(0);
            r.deleteContents();
            var tn = document.createTextNode(ch);
            r.insertNode(tn);
            r.setStartAfter(tn);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
        } else if (el.textContent !== undefined) {
            el.textContent += ch;
        }
    }

    function trigger(el) {
        var doc = targetIsIframe ? el.ownerDocument : document;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function typeText(text) {
        if (!targetInput) {
            updateStatus('⚠ 请先点击网页中的输入框');
            typing = false;
            return;
        }

        var el = targetInput;
        if (!targetIsIframe) {
            el.focus();
        }

        var chars = text.split('');
        var i = 0;

        function next() {
            if (!typing || i >= chars.length) {
                typing = false;
                if (i >= chars.length) {
                    updateStatus('✅ 录入完成 ' + i + ' 字');
                    setTimeout(function () { updateStatus(''); }, 2000);
                }
                return;
            }

            var ch = chars[i];

            fire(el, 'keydown', ch);
            fire(el, 'keypress', ch);

            insertChar(el, ch);

            trigger(el);
            fire(el, 'keyup', ch);

            i++;
            var jitter = Math.floor(Math.random() * jitterRange * 2) - jitterRange;
            typeTimer = setTimeout(next, Math.max(10, typeSpeed + jitter));
        }

        next();
    }

    // ====== 粘贴拦截开关 ======
    var interceptPaste = true;

    // 拦截页面上的粘贴（普通输入框）
    document.addEventListener('paste', function (e) {
        if (!interceptPaste || typing) return;

        var el = document.activeElement;
        if (!el || el === document.body || el.id === 'sim-textarea') return;

        var result = getEditableTarget(el);
        if (!result.el) return;

        var text = '';
        try {
            text = (e.clipboardData || window.clipboardData).getData('text/plain');
        } catch (ex) {}
        if (!text) return;

        e.preventDefault();
        e.stopPropagation();

        targetInput = result.el;
        targetIsIframe = result.iframe;
        typing = true;
        updateStatus('▶ 录入中... ' + text.length + ' 字');
        typeText(text);
    }, true);

    // ====== 面板 ======

    function onPanelPaste(e) {
        if (typing) return;
        if (!targetInput) {
            updateStatus('⚠ 请先在网页中点击要输入的文本框');
            return;
        }
        setTimeout(function () {
            var ta = document.getElementById('sim-textarea');
            var text = ta ? ta.value : '';
            if (!text.trim()) return;
            typing = true;
            updateStatus('▶ 录入中... ' + text.length + ' 字');
            typeText(text);
        }, 100);
    }

    function startFromPanel() {
        if (typing) return;
        if (!targetInput) {
            updateStatus('⚠ 请先在网页中点击要输入的文本框');
            return;
        }
        var ta = document.getElementById('sim-textarea');
        var text = ta ? ta.value.trim() : '';
        if (!text) {
            updateStatus('⚠ 请先粘贴文字到面板');
            return;
        }
        typing = true;
        updateStatus('▶ 录入中... ' + text.length + ' 字');
        typeText(text);
    }

    function stopTyping() {
        typing = false;
        clearTimeout(typeTimer);
        updateStatus('⏹ 已停止');
        setTimeout(function () { updateStatus(''); }, 1500);
    }

    function updateStatus(msg) {
        var s = document.getElementById('sim-status');
        if (s) s.textContent = msg || '';
    }

    function createPanel() {
        var panel = document.createElement('div');
        panel.id = 'sim-panel';
        panel.style.cssText = [
            'position:fixed;bottom:20px;right:20px;z-index:2147483646;',
            'background:#fff;padding:10px 12px;border-radius:8px;',
            'box-shadow:0 4px 20px rgba(0,0,0,0.15);',
            'font-family:"Microsoft YaHei",sans-serif;font-size:13px;',
            'border:1px solid #e0e0e0;user-select:none;',
            'display:flex;flex-direction:column;gap:4px;min-width:220px;'
        ].join('');

        var status = document.createElement('div');
        status.id = 'sim-status';
        status.style.cssText = 'font-size:11px;color:#4CAF50;min-height:16px;';

        var body = document.createElement('div');
        body.className = 'sim-body';
        body.style.cssText = 'display:flex;gap:8px;';

        var textarea = document.createElement('textarea');
        textarea.id = 'sim-textarea';
        textarea.placeholder = '粘贴文字到这里，自动录入';
        textarea.style.cssText = [
            'width:180px;height:52px;font-size:12px;padding:4px;',
            'border:1px solid #ccc;border-radius:4px;',
            'resize:vertical;box-sizing:border-box;'
        ].join('');
        textarea.addEventListener('paste', onPanelPaste);

        var btnCol = document.createElement('div');
        btnCol.style.cssText = 'display:flex;flex-direction:column;gap:4px;';

        var startBtn = document.createElement('button');
        startBtn.textContent = '▶';
        startBtn.title = '手动开始录入';
        startBtn.style.cssText = 'padding:4px 10px;background:#4CAF50;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:14px;';
        startBtn.onclick = startFromPanel;

        var stopBtn = document.createElement('button');
        stopBtn.textContent = '⏹';
        stopBtn.title = '停止录入';
        stopBtn.style.cssText = 'padding:4px 10px;background:#f44336;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:14px;';
        stopBtn.onclick = stopTyping;

        // 拦截粘贴开关
        var cbLabel = document.createElement('label');
        cbLabel.style.cssText = 'display:flex;align-items:center;gap:2px;font-size:10px;cursor:pointer;color:#666;margin-top:2px;';
        var cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.style.cssText = 'margin:0;';
        cb.onchange = function () { interceptPaste = this.checked; };
        cbLabel.appendChild(cb);
        cbLabel.appendChild(document.createTextNode('拦截粘贴'));

        var speedSelect = document.createElement('select');
        speedSelect.style.cssText = 'font-size:10px;padding:1px;margin-top:2px;';
        speedSelect.innerHTML = [
            '<option value="30">30ms</option>',
            '<option value="50">50ms</option>',
            '<option value="80" selected>80ms</option>',
            '<option value="150">150ms</option>',
            '<option value="300">300ms</option>'
        ].join('');
        speedSelect.onchange = function () { typeSpeed = parseInt(this.value); };

        btnCol.appendChild(startBtn);
        btnCol.appendChild(stopBtn);
        btnCol.appendChild(cbLabel);
        btnCol.appendChild(speedSelect);

        body.appendChild(textarea);
        body.appendChild(btnCol);

        var toggle = document.createElement('button');
        toggle.textContent = '▾';
        toggle.style.cssText = 'position:absolute;top:2px;right:4px;padding:0 4px;font-size:14px;line-height:1.2;cursor:pointer;border:none;background:transparent;color:#999;';
        toggle.onclick = function () {
            var hidden = body.style.display === 'none';
            body.style.display = hidden ? '' : 'none';
            status.style.display = hidden ? '' : 'none';
            toggle.textContent = hidden ? '▾' : '▸';
        };

        panel.appendChild(status);
        panel.appendChild(body);
        panel.appendChild(toggle);
        document.body.appendChild(panel);

        makeDraggable(panel);

        // 扫描现有编辑器 iframe
        scanEditorIframes();
        // 延迟再扫一次（有些编辑器懒加载）
        setTimeout(scanEditorIframes, 2000);
    }

    function makeDraggable(el) {
        var ox, oy, dragging = false;
        el.addEventListener('mousedown', function (e) {
            if (e.target.tagName === 'BUTTON' || e.target.tagName === 'TEXTAREA' ||
                e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT' ||
                e.target.tagName === 'LABEL') return;
            dragging = true;
            ox = e.clientX - el.offsetLeft;
            oy = e.clientY - el.offsetTop;
            el.style.cursor = 'grabbing';
        });
        document.addEventListener('mousemove', function (e) {
            if (!dragging) return;
            el.style.left = (e.clientX - ox) + 'px';
            el.style.top = (e.clientY - oy) + 'px';
            el.style.bottom = 'auto';
            el.style.right = 'auto';
        });
        document.addEventListener('mouseup', function () {
            dragging = false;
            el.style.cursor = '';
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', createPanel);
    } else {
        createPanel();
    }
})();
