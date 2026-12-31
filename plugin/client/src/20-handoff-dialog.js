      // ============================================================================
      // client/src/20-handoff-dialog.js — HandoffDialog（上）：状态、图片处理与提交动作
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      function optionDomId(listId, value) {
        return listId + '-opt-' + String(value).replace(/[^a-zA-Z0-9_-]/g, '_')
      }

      // --- 弹框：交接为新对话（Flexoki Ink & Copper 重构版）---
      function HandoffDialog(props) {
        var state = props.state || {}
        var focusPair = useState('')
        var focus = focusPair[0]
        var setFocus = focusPair[1]
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var closingPair = useState(false)
        var closing = closingPair[0]
        var setClosing = closingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var optionsPair = useState(null)
        var options = optionsPair[0]
        var setOptions = optionsPair[1]
        var optionsRef = useRef(null)
        var optionsPromiseRef = useRef(null)
        var optionsErrorPair = useState(null)
        var optionsError = optionsErrorPair[0]
        var setOptionsError = optionsErrorPair[1]
        var presetPair = useState('')
        var preset = presetPair[0]
        var setPreset = presetPair[1]
        var providerPair = useState('')
        var provider = providerPair[0]
        var setProvider = providerPair[1]
        var modelPair = useState('')
        var model = modelPair[0]
        var setModel = modelPair[1]
        var effortPair = useState('')
        var effort = effortPair[0]
        var setEffort = effortPair[1]
        var teamPair = useState(false)
        var teamEnabled = teamPair[0]
        var setTeamEnabled = teamPair[1]
        var imagesPair = useState([])
        var images = imagesPair[0]
        var setImages = imagesPair[1]
        var autoSendPair = useState(function () { try { return localStorage.getItem('kt-rewind:handoff-auto-send') !== '0' } catch { return true } })
        var autoSendFirst = autoSendPair[0]
        var setAutoSendFirst = autoSendPair[1]
        var draftStatusPair = useState('idle')
        var draftStatus = draftStatusPair[0]
        var setDraftStatus = draftStatusPair[1]
        var dragPair = useState(false)
        var dragActive = dragPair[0]
        var setDragActive = dragPair[1]
        var readingPair = useState(false)
        var readingImages = readingPair[0]
        var setReadingImages = readingPair[1]
        var fileInputRef = useRef(null)
        var imagesRef = useRef([])
        var closeTimerRef = useRef(null)
        var focusRef = useRef(null)
        var selRef = useRef(null)
        imagesRef.current = images

        function cleanImageFileName(raw, index) {
          var text = String(raw || '')
          var kept = []
          for (var ci = 0; ci < text.length; ci++) {
            var code = text.charCodeAt(ci)
            if (code > 31 && (code < 127 || code > 159)) kept.push(text[ci])
          }
          var name = kept.join('').trim()
          if (name.length > 80) {
            var dot = name.lastIndexOf('.')
            var ext = dot > 0 ? name.slice(dot) : ''
            if (ext.length < 20) name = name.slice(0, 80 - ext.length) + ext
            else name = name.slice(0, 80)
          }
          return name || ('image-' + (index || 1))
        }

        function imageMediaTypeOf(file) {
          var direct = normalizeHandoffImageType(file && file.type)
          if (direct) return direct
          var name = String((file && file.name) || '').toLowerCase()
          if (/\.png$/i.test(name)) return 'image/png'
          if (/\.jpe?g$/i.test(name)) return 'image/jpeg'
          if (/\.webp$/i.test(name)) return 'image/webp'
          if (/\.gif$/i.test(name)) return 'image/gif'
          return null
        }

        function readFileDataUrl(file) {
          return new Promise(function (resolve, reject) {
            var reader = new FileReader()
            reader.onload = function () { resolve(String(reader.result || '')) }
            reader.onerror = function () { reject(new Error('读取图片失败：' + (file.name || ''))) }
            reader.readAsDataURL(file)
          })
        }

        function dataUrlBase64(dataUrl) {
          var comma = dataUrl.indexOf(',')
          return comma === -1 ? dataUrl : dataUrl.slice(comma + 1)
        }

        function loadImageElement(src) {
          return new Promise(function (resolve, reject) {
            var img = new Image()
            img.onload = function () { resolve(img) }
            img.onerror = function () { reject(new Error('图片解码失败')) }
            img.src = src
          })
        }

        function loadDecodedImage(file, dataUrl) {
          if (typeof createImageBitmap === 'function') {
            return createImageBitmap(file).then(function (bmp) {
              return { el: bmp, width: bmp.width, height: bmp.height, close: function () { if (bmp.close) bmp.close() } }
            }, function () {
              return loadImageElement(dataUrl).then(function (img) {
                return { el: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: null }
              })
            })
          }
          return loadImageElement(dataUrl).then(function (img) {
            return { el: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: null }
          })
        }

        function compressHandoffImage(file, dataUrl, mediaType) {
          return loadDecodedImage(file, dataUrl).then(function (decoded) {
            try {
              var w = decoded.width || 0
              var h = decoded.height || 0
              if (!w || !h) throw new Error('invalid image size')
              var scale = Math.min(1, 1920 / Math.max(w, h))
              if (file.size <= 1.2 * 1024 * 1024 && scale === 1) {
                if (decoded.close) decoded.close()
                return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
              }
              var canvas = document.createElement('canvas')
              canvas.width = Math.max(1, Math.round(w * scale))
              canvas.height = Math.max(1, Math.round(h * scale))
              var outType = mediaType === 'image/png' ? 'image/png' : (mediaType === 'image/webp' ? 'image/webp' : 'image/jpeg')
              var ctx2d = canvas.getContext('2d')
              if (outType === 'image/jpeg') {
                ctx2d.fillStyle = '#ffffff'
                ctx2d.fillRect(0, 0, canvas.width, canvas.height)
              }
              ctx2d.drawImage(decoded.el, 0, 0, canvas.width, canvas.height)
              if (decoded.close) decoded.close()
              var outUrl = canvas.toDataURL(outType, outType === 'image/png' ? undefined : 0.88)
              return { mediaType: outType, data: dataUrlBase64(outUrl) }
            } catch {
              if (decoded.close) decoded.close()
              return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
            }
          }, function () {
            return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
          })
        }

        function fileToHandoffImage(file, index) {
          var mediaType = imageMediaTypeOf(file)
          if (!mediaType) return Promise.reject(new Error('图片「' + (file.name || '') + '」格式不支持，仅支持 PNG、JPEG、WebP 或 GIF'))
          if (file.size > 12 * 1024 * 1024) return Promise.reject(new Error('图片超过 12MB，请先压缩：' + (file.name || '')))
          return readFileDataUrl(file).then(function (dataUrl) {
            var name = cleanImageFileName(file.name, index)
            var makeItem = function (type, base64) {
              return { id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), name: name, mediaType: type, data: base64, preview: 'data:' + type + ';base64,' + base64 }
            }
            if (mediaType === 'image/gif') return makeItem(mediaType, dataUrlBase64(dataUrl))
            return compressHandoffImage(file, dataUrl, mediaType).then(function (res) { return makeItem(res.mediaType, res.data) })
          })
        }

        function addImageFiles(fileList) {
          if (pending) return
          var all = fileList ? Array.prototype.slice.call(fileList) : []
          var imageFiles = all.filter(function (file) {
            if (!file) return false
            var typeOk = typeof file.type === 'string' && file.type.toLowerCase().indexOf('image/') === 0
            var extOk = /\.(png|jpe?g|webp|gif)$/i.test(file.name || '')
            return typeOk || extOk
          })
          if (imageFiles.length === 0) {
            if (all.length > 0) setError('请选择 PNG、JPEG、WebP 或 GIF 图片')
            return
          }
          setReadingImages(true)
          Promise.all(imageFiles.map(function (file, idx) {
            return fileToHandoffImage(file, imagesRef.current.length + idx + 1).then(
              function (item) { return { item: item } },
              function (err) { return { error: err && err.message ? err.message : '读取图片失败' } }
            )
          })).then(function (results) {
            var batchItems = []
            var firstError = null
            results.forEach(function (r) {
              if (r.item) batchItems.push(r.item)
              else if (r.error && !firstError) firstError = r.error
            })
            var merged = mergeHandoffImages(imagesRef.current, batchItems)
            imagesRef.current = merged.images
            setImages(merged.images)
            setReadingImages(false)
            if (firstError) setError(firstError)
            else if (merged.error) setError(merged.error)
          }, function (err) {
            setReadingImages(false)
            setError(err && err.message ? err.message : '读取图片失败')
          })
        }

        useEffect(function () {
          return function () { if (closeTimerRef.current) clearTimeout(closeTimerRef.current) }
        }, [])

        function requestClose() {
          if (pending || closing) return
          setClosing(true)
          closeTimerRef.current = setTimeout(function () { props.onClose() }, 175)
        }

        function groupsOf(data) {
          var groups = data && Array.isArray(data.groups) ? data.groups : (data && data.models && Array.isArray(data.models.groups) ? data.models.groups : [])
          var copy = groups.slice()
          var found = false
          for (var index = 0; index < copy.length; index += 1) {
            var group = copy[index]
            if (!group || group.id !== provider) continue
            if (Array.isArray(group.models) && group.models.some(function (entry) { return entry && entry.id === model })) found = true
          }
          if (!found && provider !== '' && model !== '') {
            copy.push({ id: provider, name: provider, models: [{ id: model, name: model }] })
          }
          return copy
        }

        function findModel(groups, wantedProvider, wantedModel) {
          for (var gi = 0; gi < groups.length; gi += 1) {
            var group = groups[gi]
            if (!group || group.id !== wantedProvider) continue
            if (!Array.isArray(group.models)) continue
            for (var mi = 0; mi < group.models.length; mi += 1) {
              if (group.models[mi] && group.models[mi].id === wantedModel) return group.models[mi]
            }
          }
          return null
        }

        useEffect(function () {
          var cancelled = false
          if (typeof state.sessionId !== 'string' || state.sessionId === '') return undefined
          var p = callTidy('handoffOptions', [state.sessionId]).then(function (raw) {
            if (cancelled) return null
            var out = parseTidyInner(raw)
            if (!out.ok) { setOptionsError(out.error || '读取交接选项失败'); return null }
            var data = out.data || {}
            var current = data.current || {}
            var groups = data.models && Array.isArray(data.models.groups) ? data.models.groups.slice() : []
            var wantedProvider = current.provider || (data.models && data.models.default && data.models.default.provider) || ''
            var wantedModel = current.model || (data.models && data.models.default && data.models.default.model) || ''
            var found = false
            for (var gi = 0; gi < groups.length; gi += 1) {
              var group = groups[gi]
              if (!group || group.id !== wantedProvider || !Array.isArray(group.models)) continue
              if (group.models.some(function (entry) { return entry && entry.id === wantedModel })) found = true
            }
            if (!found && wantedProvider !== '' && wantedModel !== '') {
              groups.push({ id: wantedProvider, name: wantedProvider, models: [{ id: wantedModel, name: wantedModel }] })
            }
            var meta = findModel(groups, wantedProvider, wantedModel)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var wantedEffort = pickInitialEffort(efforts, current.reasoningEffort, meta && meta.reasoning && meta.reasoning.defaultEffort)
            if (wantedEffort !== '' && !efforts.some(function (entry) { return entry && entry.id === wantedEffort })) {
              efforts = efforts.concat([{ id: wantedEffort, name: wantedEffort }])
            }
            var presets = Array.isArray(data.presets) ? data.presets.slice() : []
            var wantedPreset = current.agentPreset || ''
            if (wantedPreset === '') {
              var defaultPreset = presets.find(function (entry) { return entry && entry.isDefault === true })
              if (defaultPreset) wantedPreset = defaultPreset.id
            }
            if (wantedPreset !== '' && !presets.some(function (entry) { return entry && entry.id === wantedPreset })) {
              presets.push({ id: wantedPreset, name: wantedPreset })
            }
            var loaded = { presets: presets, groups: groups, teamAvailable: data.teamAvailable !== false, current: current }
            optionsRef.current = loaded
            setOptions(loaded)
            setProvider(wantedProvider)
            setModel(wantedModel)
            setEffort(wantedEffort)
            setPreset(wantedPreset)
            setTeamEnabled(current.teamEnabled === true && data.teamAvailable !== false)
            setDraftStatus(data.draft && typeof data.draft.status === 'string' ? data.draft.status : 'idle')
            return loaded
          }, function (caught) { if (!cancelled) setOptionsError(formatRemoteError(caught)); return null })
          optionsPromiseRef.current = p
          return function () { cancelled = true }
        }, [state.sessionId])

        useEffect(function () {
          if (draftStatus !== 'preparing' || typeof state.sessionId !== 'string' || state.sessionId === '') return undefined
          var attempts = 0
          var timer = setInterval(function () {
            attempts += 1
            if (attempts > 16) { clearInterval(timer); return }
            callTidy('tidyCall', [JSON.stringify({ op: 'handoffDraftStatus', sessionId: state.sessionId })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (out.ok && out.data && typeof out.data.status === 'string') setDraftStatus(out.data.status)
            }, function () {})
          }, 2500)
          return function () { clearInterval(timer) }
        }, [state.sessionId, draftStatus])

        function chooseModel(encoded) {
          var pair
          try { pair = JSON.parse(encoded) } catch { pair = null }
          if (!Array.isArray(pair) || pair.length !== 2) return
          var nextProvider = String(pair[0] || '')
          var nextModel = String(pair[1] || '')
          setProvider(nextProvider)
          setModel(nextModel)
          var groups = options ? groupsOf(options) : []
          var meta = findModel(groups, nextProvider, nextModel)
          var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
          var nextEffort = pickInitialEffort(efforts, '', meta && meta.reasoning && meta.reasoning.defaultEffort)
          setEffort(nextEffort)
        }

        function doSubmit(loadedOpts) {
          var curSel = selRef.current || {}
          var selPreset = curSel.preset !== undefined ? curSel.preset : preset
          var selProvider = curSel.provider !== undefined ? curSel.provider : provider
          var selModel = curSel.model !== undefined ? curSel.model : model
          var selEffort = curSel.effort !== undefined ? curSel.effort : effort
          var selTeam = curSel.teamEnabled !== undefined ? curSel.teamEnabled : teamEnabled
          var useOpts = loadedOpts !== undefined ? loadedOpts : options
          var imagePayload = images.map(function (item) { return { name: item.name, mediaType: item.mediaType, data: item.data } })
          var imgCheck = validateHandoffImageList(imagePayload)
          if (!imgCheck.ok) {
            setPending(false)
            setError(imgCheck.error)
            return
          }
          var request
          try { localStorage.setItem('kt-rewind:handoff-auto-send', autoSendFirst ? '1' : '0') } catch { /* ignore */ }
          if (!useOpts) {
            var fallbackPayload = { deferFirstPrompt: !autoSendFirst }
            if (selPreset !== '') fallbackPayload.agentPreset = selPreset
            if (imgCheck.images.length > 0) fallbackPayload.images = imgCheck.images
            request = callTidy('handoffSessionWithOptions', [state.sessionId, focus.trim(), JSON.stringify(fallbackPayload)])
          } else {
            var groups = groupsOf(useOpts)
            var meta = findModel(groups, selProvider, selModel)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var payload = { teamEnabled: useOpts.teamAvailable === false ? false : !!selTeam, deferFirstPrompt: !autoSendFirst }
            if (selPreset !== '') payload.agentPreset = selPreset
            if (imgCheck.images.length > 0) payload.images = imgCheck.images
            if (selProvider !== '' && selModel !== '') {
              payload.provider = selProvider
              payload.model = selModel
              if (efforts.length > 0 && selEffort !== '') payload.reasoningEffort = selEffort
            }
            request = callTidy('handoffSessionWithOptions', [state.sessionId, focus.trim(), JSON.stringify(payload)])
          }
          return request.then(function (raw) {
            var outcome = normalizeRemoteOutcome(raw)
            if (!outcome.ok) { setPending(false); setError(outcome.error); return }
            var value = outcome.value || {}
            if (value.ok === false) { setPending(false); setError(value.error || '交接失败'); return }
            props.onClose()
            if (value.deferredPrompt === true) {
              if (typeof value.warning === 'string' && value.warning !== '') showToast('warn', '已创建交接对话（未自动发送）；' + value.warning)
              else showToast('ok', '已填入输入框，选好预设后发送即可')
            } else if (typeof value.warning === 'string' && value.warning !== '') showToast('warn', '已创建交接对话；' + value.warning)
            else showToast('ok', '已创建交接对话并打开')
            if (typeof props.onOpenSession === 'function' && typeof value.sessionId === 'string') props.onOpenSession(value.sessionId)
            if (value.deferredPrompt === true && typeof value.draftText === 'string' && value.draftText !== '') {
              refillDraftWithRetry(ctx, value.sessionId, value.draftText)
            }
          }, function (caught) {
            setPending(false)
            setError(formatRemoteError(caught))
          })
        }

        function submit() {
          if (pending || closing) return
          setPending(true)
          setError(null)
          if (!optionsRef.current && optionsPromiseRef.current) {
            optionsPromiseRef.current.then(function (loaded) {
              doSubmit(optionsRef.current || loaded || null)
            }, function () { doSubmit(null) })
            return
          }
          void doSubmit(options)
        }
