/**
 * Michi Method Printer - client-side image slicer.
 *
 * Zero dependencies. Bootstraps off any `.michi-method` container, reads its
 * defaults from data-* attributes, builds the UI, slices an uploaded image into
 * Pokemon-card-sized tiles across a binder-slot grid, and prints them at exact
 * physical size. All work happens in the browser; nothing is uploaded.
 */
(function () {
	'use strict';

	var MM_PER_INCH = 25.4;
	var PRINT_DPI = 300; // Target resolution for the sliced tile canvases.
	var PX_PER_MM = PRINT_DPI / MM_PER_INCH;
	var THUMB_PX = 64; // Page thumbnail size (matches .mm-thumb-canvas).
	var EMPTY_COLOR = '#d1d5db'; // Pockets with no image, in previews.

	var MAX_GRID = 20;
	var PAGE_GRID = 3; // A standard binder page is 3x3 pockets.
	var MIN_ZOOM = 0.02;
	var MAX_ZOOM = 4;
	var MIN_SIDE_MM = 5; // Smallest an image can be cropped or resized to.
	var PASTEBOARD_PX = 24; // Space around the page so edge handles can be grabbed.
	var SNAP_PX = 7;
	var ACCENT = '#2f8fe0';

	// Common trading-card sizes in millimeters. Several games share the 63x88mm
	function el(tag, attrs, children) {
		var node = document.createElement(tag);
		attrs = attrs || {};
		Object.keys(attrs).forEach(function (key) {
			if (key === 'class') {
				node.className = attrs[key];
			} else if (key === 'text') {
				node.textContent = attrs[key];
			} else if (key === 'html') {
				node.innerHTML = attrs[key];
			} else if (key.indexOf('on') === 0 && typeof attrs[key] === 'function') {
				node.addEventListener(key.slice(2).toLowerCase(), attrs[key]);
			} else {
				node.setAttribute(key, attrs[key]);
			}
		});
		(children || []).forEach(function (child) {
			if (child == null) {
				return;
			}
			node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
		});
		return node;
	}

	function round(value, decimals) {
		var f = Math.pow(10, decimals || 0);
		return Math.round(value * f) / f;
	}

	function clampZoom(zoom) {
		return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
	}

	function MichiApp(root) {
		this.root = root;
		// Each page has its own grid, merged pockets and images:
		// {cols, rows, spans, items, item (the selected one)}.
		// Items are in stacking order, last on top. An item is
		// {name, source, image, cx, cy, zoom, rotation, flipH, crop}:
		// `image` is `source` with rotation/mirror applied, (cx, cy) is where the
		// center of the whole uncropped image sits on the page in mm, zoom 1 is
		// true size (one image pixel per print pixel at PRINT_DPI), and `crop` is
		// the fraction {l,t,r,b} hidden on each side.
		this.pages = [this.newPage()];
		this.page = this.pages[0]; // the page being edited
		this.state = {
			cardWidthMm: parseFloat(root.getAttribute('data-card-width-mm')) || 63,
			cardHeightMm: parseFloat(root.getAttribute('data-card-height-mm')) || 88,
			spanEnabled: root.getAttribute('data-span-enabled') === 'true', // off by default
			vGapMm: parseFloat(root.getAttribute('data-vgap-mm')) || 0, // vertical seam (between columns)
			hGapMm: parseFloat(root.getAttribute('data-hgap-mm')) || 0, // horizontal seam (between rows)
			markColor: (function (mc) {
				if (mc === 'white') {
					return '#ffffff';
				}
				if (/^#[0-9a-fA-F]{6}$/.test(mc || '')) {
					return mc;
				}
				return '#000000'; // black, none, or anything unrecognized
			})(root.getAttribute('data-mark-color')),
			showMarks: root.getAttribute('data-mark-color') !== 'none',
			units: 'mm',
			selectMode: false, // when true, dragging selects pockets instead of moving images
			selection: null // committed selection rect {c0,r0,c1,r1} or null
		};
		// cols, rows and spans belong to the current page; read and write them
		// through `state` like every other setting.
		var self = this;
		['cols', 'rows', 'spans'].forEach(function (key) {
			Object.defineProperty(self.state, key, {
				get: function () { return self.page[key]; },
				set: function (value) { self.page[key] = value; }
			});
		});
		this.build();
		this.refreshControlValues();
		this.renderPreview();
	}

	// The current page's images and its selected image.
	['items', 'item'].forEach(function (key) {
		Object.defineProperty(MichiApp.prototype, key, {
			get: function () { return this.page[key]; },
			set: function (value) { this.page[key] = value; }
		});
	});

	MichiApp.prototype.newPage = function () {
		return {
			cols: parseInt(this.root.getAttribute('data-default-cols'), 10) || 3,
			rows: parseInt(this.root.getAttribute('data-default-rows'), 10) || 1,
			spans: [], // merged pockets: array of {c0,r0,c1,r1} inclusive rectangles
			items: [],
			item: null
		};
	};

	/** Run `fn` with `page` as the current page, then switch back. */
	MichiApp.prototype.withPage = function (page, fn) {
		var editing = this.page;
		this.page = page;
		try {
			fn.call(this);
		} finally {
			this.page = editing;
		}
	};

	/** Printed cell size in mm (the user-entered card size). */
	MichiApp.prototype.cellWmm = function () {
		return this.state.cardWidthMm;
	};
	MichiApp.prototype.cellHmm = function () {
		return this.state.cardHeightMm;
	};

	/** Seam gaps and spans only take effect when spanning is enabled. */
	MichiApp.prototype.vGap = function () {
		return this.state.spanEnabled ? Math.max(0, this.state.vGapMm || 0) : 0;
	};
	MichiApp.prototype.hGap = function () {
		return this.state.spanEnabled ? Math.max(0, this.state.hGapMm || 0) : 0;
	};
	MichiApp.prototype.activeSpans = function () {
		return this.state.spanEnabled ? (this.state.spans || []) : [];
	};

	MichiApp.prototype.markColorHex = function () {
		return this.state.markColor;
	};

	MichiApp.prototype.syncCutLineControl = function () {
		if (this.markColorInput) {
			this.markColorInput.style.display = this.state.showMarks ? '' : 'none';
		}
	};

	MichiApp.prototype.marksVisible = function () {
		return this.state.showMarks;
	};

	MichiApp.prototype.updateZoomLabel = function () {
		if (this.zoomValue) {
			this.zoomValue.textContent = Math.round((this.item ? this.item.zoom : 1) * 100) + '%';
		}
	};

	MichiApp.prototype.toDisplay = function (mm) {
		return this.state.units === 'in' ? round(mm / MM_PER_INCH, 3) : round(mm, 2);
	};

	MichiApp.prototype.fromDisplay = function (value) {
		var n = parseFloat(value);
		if (isNaN(n)) {
			return 0;
		}
		return this.state.units === 'in' ? n * MM_PER_INCH : n;
	};

	MichiApp.prototype.build = function () {
		var self = this;
		this.root.innerHTML = '';

		// ---- Screen-only tool UI ----
		this.tool = el('div', { class: 'mm-tool' });

		// Dropzone / file input.
		this.fileInput = el('input', { type: 'file', accept: 'image/*', multiple: 'multiple', class: 'mm-file-input' });
		this.fileInput.addEventListener('change', function () {
			self.addFiles(self.fileInput.files);
			self.fileInput.value = ''; // let the same file be added again
		});
		this.replaceInput = el('input', { type: 'file', accept: 'image/*', class: 'mm-file-input' });
		this.replaceInput.addEventListener('change', function () {
			self.replaceFile(self.replaceInput.files);
			self.replaceInput.value = '';
		});

		this.dropzone = el('div', { class: 'mm-dropzone', tabindex: '0', role: 'button' }, [
			el('div', { class: 'mm-dropzone-inner' }, [
				el('strong', { text: 'Drop one or more images here' }),
				el('span', { text: 'or click to choose files' }),
				el('small', { text: 'Your images stay on your device.' })
			]),
			this.fileInput
		]);
		this.dropzone.addEventListener('click', function () {
			self.fileInput.click();
		});
		this.dropzone.addEventListener('keydown', function (e) {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				self.fileInput.click();
			}
		});

		// One thumbnail per page.
		this.strip = el('div', { class: 'mm-strip', role: 'group', 'aria-label': 'Pages' });

		// The dropzone and the preview share one box (appended together below):
		// the dropzone is the empty state, the grid takes over once an image loads.

		// Zoom control, kept next to the preview so it sits right by the image.
		this.zoomInput = el('input', { type: 'range', min: String(MIN_ZOOM * 100), max: '400', step: '1', class: 'mm-range' });
		this.zoomValue = el('span', { class: 'mm-range-value' });
		this.zoomInput.addEventListener('input', function () {
			var pct = parseInt(self.zoomInput.value, 10) || 100;
			if (self.item) {
				// Scale around the middle of what is visible, not the full image.
				var before = self.frameRect(self.item);
				self.item.zoom = clampZoom(pct / 100);
				self.centerFrame(self.item, before.x + before.w / 2, before.y + before.h / 2);
			}
			self.updateZoomLabel();
			self.renderPreview();
		});
		var zoomBar = el('div', { class: 'mm-zoom-bar' }, [
			el('span', { class: 'mm-label', text: 'Zoom (100% = true size)' }),
			el('div', { class: 'mm-inline' }, [this.zoomInput, this.zoomValue])
		]);

		// Preview.
		this.previewCanvas = el('canvas', { class: 'mm-preview-canvas' });

		// Edge steppers: add/remove a column (right edge) or row (bottom edge),
		// right next to the grid. They stay in sync with the top number inputs.
		this.colStepValue = el('span', { class: 'mm-step-value' });
		this.rowStepValue = el('span', { class: 'mm-step-value' });
		this.colMinus = el('button', { type: 'button', class: 'mm-step-btn', text: '\u2212', title: 'Remove column', onClick: function () { self.nudgeGrid(-1, 0); } });
		this.rowMinus = el('button', { type: 'button', class: 'mm-step-btn', text: '\u2212', title: 'Remove row', onClick: function () { self.nudgeGrid(0, -1); } });
		this.colStepper = el('div', { class: 'mm-stepper mm-stepper--cols' }, [
			el('span', { class: 'mm-step-label', text: 'Cols' }),
			el('button', { type: 'button', class: 'mm-step-btn', text: '+', title: 'Add column', onClick: function () { self.nudgeGrid(1, 0); } }),
			this.colStepValue,
			this.colMinus
		]);
		this.rowStepper = el('div', { class: 'mm-stepper mm-stepper--rows' }, [
			el('span', { class: 'mm-step-label', text: 'Rows' }),
			this.rowMinus,
			this.rowStepValue,
			el('button', { type: 'button', class: 'mm-step-btn', text: '+', title: 'Add row', onClick: function () { self.nudgeGrid(0, 1); } })
		]);
		this.gridStage = el('div', { class: 'mm-grid-stage' }, [
			this.previewCanvas,
			this.colStepper,
			this.rowStepper
		]);

		this.previewHint = el('div', { class: 'mm-preview-hint' });

		function imageButton(text, title, onClick) {
			return el('button', { type: 'button', class: 'mm-span-btn', text: text, title: title, onClick: onClick });
		}
		this.imageBar = el('div', { class: 'mm-image-bar' }, [
			imageButton('+ Add images', 'Add more images to this page', function () { self.fileInput.click(); }),
			imageButton('Fill page', 'Cover the whole page with this image', function () {
				self.coverRect(self.item, self.pageRect());
				self.refreshControlValues();
				self.renderPreview();
			}),
			imageButton('Bring to front', 'Show this image above the others', function () { self.restack(true); }),
			imageButton('Send to back', 'Show this image behind the others', function () { self.restack(false); }),
			imageButton('Remove image', 'Remove this image from the page', function () { self.removeItem(self.item); })
		]);

		// "Change image" lives in the corner of the preview box (only with an image).
		this.changeButton = el('button', {
			type: 'button',
			class: 'mm-change-btn mm-when-image',
			text: 'Change image',
			onClick: function () {
				self.replaceInput.click();
			}
		});

		// Rotate controls in the opposite corner of the preview box.
		this.rotateBar = el('div', { class: 'mm-rotate-bar' }, [
			el('button', { type: 'button', class: 'mm-rotate-btn', text: '\u21BA', title: 'Rotate left', onClick: function () { self.rotate(-1); } }),
			el('button', { type: 'button', class: 'mm-rotate-btn', text: '\u21BB', title: 'Rotate right', onClick: function () { self.rotate(1); } }),
			el('button', {
				type: 'button',
				class: 'mm-rotate-btn',
				title: 'Mirror (flip horizontally)',
				html:
					'<svg class="mm-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" ' +
					'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
					'<line x1="12" y1="3" x2="12" y2="21" stroke-dasharray="2 2"></line>' +
					'<path d="M9 6 L4 12 L9 18 Z"></path>' +
					'<path d="M15 6 L20 12 L15 18 Z"></path>' +
					'</svg>',
				onClick: function () { self.flip(); }
			})
		]);

		this.previewWrap = el('div', { class: 'mm-preview' }, [
			this.dropzone,
			this.replaceInput,
			this.changeButton,
			this.rotateBar,
			zoomBar,
			this.gridStage,
			this.imageBar,
			this.previewHint
		]);

		// Files can be dropped anywhere on the box, with or without images in it.
		['dragenter', 'dragover'].forEach(function (evt) {
			self.previewWrap.addEventListener(evt, function (e) {
				e.preventDefault();
				self.previewWrap.classList.add('is-dragover');
			});
		});
		['dragleave', 'drop'].forEach(function (evt) {
			self.previewWrap.addEventListener(evt, function (e) {
				e.preventDefault();
				self.previewWrap.classList.remove('is-dragover');
			});
		});
		this.previewWrap.addEventListener('drop', function (e) {
			if (e.dataTransfer) {
				self.addFiles(e.dataTransfer.files);
			}
		});

		// Controls first, then the page strip and the combined upload/preview box.
		this.tool.appendChild(this.buildControls());
		this.tool.appendChild(this.strip);
		this.tool.appendChild(this.previewWrap);
		this.attachDrag();

		// Resolution / print-quality badge.
		this.qualityEl = el('div', { class: 'mm-quality', style: 'display:none;' });
		this.tool.appendChild(this.qualityEl);

		// Actions + tips.
		this.printButton = el('button', {
			type: 'button',
			class: 'mm-print-btn',
			text: 'Print Tiles',
			disabled: 'disabled',
			onClick: function () {
				self.print();
			}
		});
		this.tool.appendChild(el('div', { class: 'mm-actions' }, [this.printButton]));

		this.tool.appendChild(
			el('p', { class: 'mm-print-note' }, [
				el('strong', { text: 'Tip: ' }),
				el('span', {
					text:
						'in your browser print dialog set Scale to 100% (or "Actual size") and turn off "Fit to page", ' +
						'otherwise the cards will not be the right size for your binder.'
				})
			])
		);

		this.root.appendChild(this.tool);

		// ---- Print-only output ----
		this.printRoot = el('div', { class: 'mm-print-root' });
		this.root.appendChild(this.printRoot);
	};

	MichiApp.prototype.buildControls = function () {
		var self = this;
		var controls = el('div', { class: 'mm-controls' });

		// Grid columns/rows are set with the +/- steppers on the grid edges.

		// Card size: a single width x height in mm. Defaults to a Pokemon card;
		// the tooltip suggests sizes for a snugger sleeve or VaultX pocket fit.
		this.cardWInput = el('input', { type: 'number', step: 'any', min: '1', class: 'mm-num' });
		this.cardHInput = el('input', { type: 'number', step: 'any', min: '1', class: 'mm-num' });
		this.cardWInput.addEventListener('input', function () {
			self.state.cardWidthMm = self.fromDisplay(self.cardWInput.value);
			self.renderPreview();
		});
		this.cardHInput.addEventListener('input', function () {
			self.state.cardHeightMm = self.fromDisplay(self.cardHInput.value);
			self.renderPreview();
		});
		controls.appendChild(
			this.field(
				'Card size (mm)',
				el('div', { class: 'mm-inline' }, [
					this.cardWInput,
					el('span', { class: 'mm-x', text: 'x' }),
					this.cardHInput
				]),
				'63x88mm matches a Pokemon card. 64x89mm is more snug in a TCG ' +
					'sleeve, and 69x94mm more completely fills a VaultX binder pocket.'
			)
		);

		// Master toggle for the whole spanning feature. When off, the seam-gap
		// inputs and pocket-selection controls below are hidden, and spanning
		// has no effect on the geometry.
		this.spanEnableToggle = el('input', { type: 'checkbox', class: 'mm-check' });
		this.spanEnableToggle.addEventListener('change', function () {
			self.setSpanEnabled(self.spanEnableToggle.checked);
		});
		var spanEnableField = el('div', { class: 'mm-field mm-field--wide' }, [
			el('label', { class: 'mm-checkline' }, [
				this.spanEnableToggle,
				el('span', { text: 'Span artwork across multiple pockets' })
			])
		]);
		controls.appendChild(spanEnableField);

		// Seam gaps: the dead strip between pocket windows. Used so a piece that
		// spans multiple pockets stays visually continuous across the divider.
		this.vGapInput = el('input', { type: 'number', step: 'any', min: '0', class: 'mm-num' });
		this.hGapInput = el('input', { type: 'number', step: 'any', min: '0', class: 'mm-num' });
		this.vGapInput.addEventListener('input', function () {
			self.state.vGapMm = Math.max(0, self.fromDisplay(self.vGapInput.value));
			self.renderPreview();
		});
		this.hGapInput.addEventListener('input', function () {
			self.state.hGapMm = Math.max(0, self.fromDisplay(self.hGapInput.value));
			self.renderPreview();
		});
		this.seamGapField = this.field(
			'Pocket seam gap (mm): width x height',
			el('div', { class: 'mm-inline' }, [
				this.vGapInput,
				el('span', { class: 'mm-x', text: 'x' }),
				this.hGapInput
			]),
			'The empty space between two binder pockets. The art prints continuously ' +
				'across this gap between pockets. About 2mm width works well for a ' +
				'VaultX binder.'
		);
		controls.appendChild(this.seamGapField);

		// Spanning: merge adjacent pockets into one uncut piece.
		this.selectToggle = el('button', {
			type: 'button',
			class: 'mm-span-btn',
			text: 'Select pockets',
			onClick: function () {
				self.setSelectMode(!self.state.selectMode);
			}
		});
		this.mergeButton = el('button', {
			type: 'button',
			class: 'mm-span-btn',
			text: 'Merge into one piece',
			onClick: function () {
				self.mergeSelection();
			}
		});
		this.splitButton = el('button', {
			type: 'button',
			class: 'mm-span-btn',
			text: 'Split',
			onClick: function () {
				self.splitSelection();
			}
		});
		this.clearSpansButton = el('button', {
			type: 'button',
			class: 'mm-span-btn',
			text: 'Clear all spans',
			onClick: function () {
				self.clearSpans();
				self.renderPreview();
			}
		});
		this.spanHint = el('div', { class: 'mm-span-hint' });
		this.spanField = this.field(
			'Span pockets (uncut)',
			el('div', { class: 'mm-span-controls' }, [
				this.selectToggle,
				this.mergeButton,
				this.splitButton,
				this.clearSpansButton,
				this.spanHint
			])
		);
		this.spanField.classList.add('mm-field--wide');
		controls.appendChild(this.spanField);

		// Cut lines: a single toggle reveals a native color picker. Toggling off
		// is the "None" option (the native picker has no "none" of its own).
		this.markShowToggle = el('input', { type: 'checkbox', class: 'mm-check' });
		this.markColorInput = el('input', { type: 'color', class: 'mm-color' });
		this.markShowToggle.addEventListener('change', function () {
			self.state.showMarks = self.markShowToggle.checked;
			self.syncCutLineControl();
			self.renderPreview();
		});
		this.markColorInput.addEventListener('input', function () {
			self.state.markColor = self.markColorInput.value;
			self.renderPreview();
		});
		controls.appendChild(
			this.field('', el('div', { class: 'mm-cutline-control' }, [
				el('label', { class: 'mm-checkline' }, [this.markShowToggle, el('span', { text: 'Show cut lines' })]),
				this.markColorInput
			]))
		);

		return controls;
	};

	MichiApp.prototype.field = function (label, control, help) {
		var children = [];
		if (label) {
			var labelChildren = [el('span', { text: label })];
			if (help) {
				labelChildren.push(
					el('span', {
						class: 'mm-help',
						'aria-label': help,
						// Inside a <label>, a click would focus the field's input;
						// suppress that so the help icon is purely informational.
						onclick: function (e) {
							e.preventDefault();
						}
					}, [
						el('span', { class: 'mm-help-icon', text: '?' }),
						el('span', { class: 'mm-tooltip', text: help })
					])
				);
			}
			children.push(el('span', { class: 'mm-label' }, labelChildren));
		}
		children.push(control);
		return el('label', { class: 'mm-field' }, children);
	};

	/** The whole page (every pocket plus the seams between them), in mm. */
	MichiApp.prototype.pageRect = function () {
		var art = this.artSizeMm();
		return { x: 0, y: 0, w: art.w, h: art.h };
	};

	/** Where the whole image would sit on the page, ignoring its crop. */
	MichiApp.prototype.imageRect = function (item) {
		var w = (item.image.width / PX_PER_MM) * item.zoom;
		var h = (item.image.height / PX_PER_MM) * item.zoom;
		return { x: item.cx - w / 2, y: item.cy - h / 2, w: w, h: h };
	};

	/** The visible (cropped) part of an image on the page, in mm. */
	MichiApp.prototype.frameRect = function (item) {
		var r = this.imageRect(item);
		var c = item.crop;
		return {
			x: r.x + c.l * r.w,
			y: r.y + c.t * r.h,
			w: r.w * (1 - c.l - c.r),
			h: r.h * (1 - c.t - c.b)
		};
	};

	/** Move an image so the middle of its visible part is at (x, y). */
	MichiApp.prototype.centerFrame = function (item, x, y) {
		var f = this.frameRect(item);
		item.cx += x - (f.x + f.w / 2);
		item.cy += y - (f.y + f.h / 2);
	};

	/** Scale and crop an image to exactly fill a rectangle. */
	MichiApp.prototype.coverRect = function (item, rect) {
		var w = item.image.width / PX_PER_MM;
		var h = item.image.height / PX_PER_MM;
		item.zoom = clampZoom(Math.max(rect.w / w, rect.h / h));
		var cropX = Math.max(0, (1 - rect.w / (w * item.zoom)) / 2);
		var cropY = Math.max(0, (1 - rect.h / (h * item.zoom)) / 2);
		item.crop = { l: cropX, r: cropX, t: cropY, b: cropY };
		item.cx = rect.x + rect.w / 2;
		item.cy = rect.y + rect.h / 2;
	};

	/**
	 * Size the grid to a lone image at true size: as many pockets as it
	 * naturally covers, up to one binder page.
	 */
	MichiApp.prototype.fitGridTo = function (item) {
		var cols = Math.round(item.image.width / PX_PER_MM / this.cellWmm());
		var rows = Math.round(item.image.height / PX_PER_MM / this.cellHmm());
		this.state.cols = Math.max(1, Math.min(PAGE_GRID, cols || 1));
		this.state.rows = Math.max(1, Math.min(PAGE_GRID, rows || 1));
		this.clearSpans();
		var page = this.pageRect();
		item.cx = page.w / 2;
		item.cy = page.h / 2;
	};

	/**
	 * Starting size and position for an image joining others: in the biggest
	 * open block of pockets, up to maxCols x maxRows, at true size or smaller.
	 * On a full page it goes on top, in the middle.
	 */
	MichiApp.prototype.placeNew = function (item, maxCols, maxRows) {
		var s = this.state;
		var w = item.image.width / PX_PER_MM;
		var h = item.image.height / PX_PER_MM;
		var best = null;

		for (var rows = 1; rows <= Math.min(maxRows, s.rows); rows++) {
			for (var cols = 1; cols <= Math.min(maxCols, s.cols); cols++) {
				var open = this.openBlock(cols, rows);
				if (!open) {
					continue;
				}
				var zoom = Math.min(1, open.wMm / w, open.hMm / h);
				if (!best || zoom > best.zoom + 0.001) {
					best = { zoom: zoom, x: open.xMm, y: open.yMm };
				}
			}
		}
		if (best) {
			item.zoom = clampZoom(best.zoom);
			item.cx = best.x + (w * item.zoom) / 2;
			item.cy = best.y + (h * item.zoom) / 2;
			return;
		}
		var page = this.pageRect();
		item.zoom = clampZoom(Math.min(1, (page.w * 0.5) / w, (page.h * 0.5) / h));
		item.cx = page.w / 2;
		item.cy = page.h / 2;
	};

	/** The first cols x rows block of pockets with no image in it, or null. */
	MichiApp.prototype.openBlock = function (cols, rows) {
		for (var r = 0; r + rows <= this.state.rows; r++) {
			for (var c = 0; c + cols <= this.state.cols; c++) {
				var block = this.pieceRectMm({ c0: c, r0: r, c1: c + cols - 1, r1: r + rows - 1 });
				if (!this.hasImage(block)) {
					return block;
				}
			}
		}
		return null;
	};

	/** Whether any image shows in a piece (see pieceRectMm). */
	MichiApp.prototype.hasImage = function (piece) {
		var slack = 0.1; // mm; ignore rounding where an image ends at a pocket edge
		return this.items.some(function (item) {
			var f = this.frameRect(item);
			return (
				f.x < piece.xMm + piece.wMm - slack && f.x + f.w > piece.xMm + slack &&
				f.y < piece.yMm + piece.hMm - slack && f.y + f.h > piece.yMm + slack
			);
		}, this);
	};

	/** The topmost image at a point on the page (mm), or null. */
	MichiApp.prototype.itemAt = function (x, y) {
		for (var i = this.items.length - 1; i >= 0; i--) {
			var f = this.frameRect(this.items[i]);
			if (x >= f.x && x <= f.x + f.w && y >= f.y && y <= f.y + f.h) {
				return this.items[i];
			}
		}
		return null;
	};

	/** Move the selected image to the top or bottom of the stack. */
	MichiApp.prototype.restack = function (toFront) {
		this.items.splice(this.items.indexOf(this.item), 1);
		this.items[toFront ? 'push' : 'unshift'](this.item);
		this.renderPreview();
	};

	/**
	 * Rotate the image 90 degrees. dir = 1 (clockwise) or -1 (counter-clockwise).
	 * We render a rotated copy into a canvas and use it as `item.image`, so the
	 * rest of the pipeline (which reads width/height and draws it) is unchanged.
	 */
	MichiApp.prototype.rotate = function (dir) {
		if (!this.item) {
			return;
		}
		var c = this.item.crop;
		this.item.rotation = (this.item.rotation + dir * 90 + 360) % 360;
		this.reorient(dir > 0 ? { l: c.b, t: c.l, r: c.t, b: c.r } : { l: c.t, t: c.r, r: c.b, b: c.l });
	};

	/** Mirror the image left-to-right. */
	MichiApp.prototype.flip = function () {
		if (!this.item) {
			return;
		}
		var c = this.item.crop;
		// The mirror is applied before rotation, so reverse the turn to mirror
		// what is on screen rather than the unrotated original.
		this.item.flipH = !this.item.flipH;
		this.item.rotation = (360 - this.item.rotation) % 360;
		this.reorient({ l: c.r, t: c.t, r: c.l, b: c.b });
	};

	/** Rebuild the selected image after a turn, keeping it where it was. */
	MichiApp.prototype.reorient = function (crop) {
		var item = this.item;
		var f = this.frameRect(item);
		item.image = this.buildTransformedImage(item);
		item.crop = crop;
		this.centerFrame(item, f.x + f.w / 2, f.y + f.h / 2);
		this.renderPreview();
	};

	/**
	 * Build a copy of the source image with the current rotation and mirror
	 * applied, so the rest of the pipeline (which reads width/height and draws
	 * it) is unchanged. The mirror is applied in source space, then rotation.
	 */
	MichiApp.prototype.buildTransformedImage = function (item) {
		var src = item.source;
		var deg = item.rotation;
		var flip = item.flipH;
		if (deg === 0 && !flip) {
			return src;
		}
		var w = src.width;
		var h = src.height;
		var canvas = document.createElement('canvas');
		var swap = deg === 90 || deg === 270;
		canvas.width = swap ? h : w;
		canvas.height = swap ? w : h;
		var ctx = canvas.getContext('2d');
		ctx.translate(canvas.width / 2, canvas.height / 2);
		ctx.rotate((deg * Math.PI) / 180);
		if (flip) {
			ctx.scale(-1, 1);
		}
		ctx.drawImage(src, -w / 2, -h / 2);
		return canvas;
	};

	/** Add or remove columns/rows from the grid (clamped to 1..MAX_GRID). */
	MichiApp.prototype.nudgeGrid = function (dCols, dRows) {
		var s = this.state;
		var before = this.pageRect();
		s.cols = Math.max(1, Math.min(MAX_GRID, s.cols + dCols));
		s.rows = Math.max(1, Math.min(MAX_GRID, s.rows + dRows));
		// Images stay put, except that a lone centered image stays centered.
		if (this.items.length === 1) {
			var after = this.pageRect();
			if (Math.abs(this.item.cx - before.w / 2) < 0.01) {
				this.item.cx = after.w / 2;
			}
			if (Math.abs(this.item.cy - before.h / 2) < 0.01) {
				this.item.cy = after.h / 2;
			}
		}
		this.clearSpans(); // pocket indices change with the grid
		this.refreshControlValues();
		this.renderPreview();
	};

	MichiApp.prototype.refreshControlValues = function () {
		this.colStepValue.textContent = this.state.cols;
		this.rowStepValue.textContent = this.state.rows;
		this.colMinus.disabled = this.state.cols <= 1;
		this.rowMinus.disabled = this.state.rows <= 1;
		this.zoomInput.value = Math.round((this.item ? this.item.zoom : 1) * 100);
		this.updateZoomLabel();
		this.markShowToggle.checked = this.state.showMarks;
		this.markColorInput.value = this.state.markColor;
		this.syncCutLineControl();
		this.cardWInput.value = this.toDisplay(this.state.cardWidthMm);
		this.cardHInput.value = this.toDisplay(this.state.cardHeightMm);
		this.vGapInput.value = this.toDisplay(this.state.vGapMm);
		this.hGapInput.value = this.toDisplay(this.state.hGapMm);
		this.syncSpanControls();
		var unitLabel = this.state.units;
		this.cardWInput.setAttribute('aria-label', 'Card width in ' + unitLabel);
		this.cardHInput.setAttribute('aria-label', 'Card height in ' + unitLabel);
	};

	/**
	 * Decode image files, then hand the results to `done` in the order given
	 * (they may finish decoding out of order). Unusable files are reported once.
	 */
	MichiApp.prototype.readImages = function (files, done) {
		files = Array.prototype.slice.call(files || []);
		var results = [];
		var failed = [];
		var pending = files.length;

		function finish(index, img) {
			if (img) {
				results[index] = { name: files[index].name || 'Image', img: img };
			} else {
				failed.push(files[index].name || 'Unnamed file');
			}
			pending--;
			if (pending > 0) {
				return;
			}
			results = results.filter(Boolean);
			if (results.length) {
				done(results);
			}
			if (failed.length) {
				window.alert('Could not load as an image: ' + failed.join(', '));
			}
		}

		files.forEach(function (file, index) {
			if (!file.type || file.type.indexOf('image/') !== 0) {
				finish(index, null);
				return;
			}
			var reader = new FileReader();
			reader.onload = function (e) {
				var img = new Image();
				img.onload = function () {
					finish(index, img);
				};
				img.onerror = function () {
					finish(index, null);
				};
				img.src = e.target.result;
			};
			reader.onerror = function () {
				finish(index, null);
			};
			reader.readAsDataURL(file);
		});
	};

	/** Add images to the current page and select the first new one. */
	MichiApp.prototype.addFiles = function (files) {
		var self = this;
		var page = this.page;
		this.readImages(files, function (loaded) {
			if (self.pages.indexOf(page) < 0) {
				return; // page removed while the files were loading
			}
			self.page = page;
			var lone = !self.items.length && loaded.length === 1;
			if (!lone) {
				// Laying out several images: give them a full binder page to work on.
				self.state.cols = Math.max(PAGE_GRID, self.state.cols);
				self.state.rows = Math.max(PAGE_GRID, self.state.rows);
			}
			// Leave room for everything being added together.
			var maxCols = loaded.length > 4 ? 1 : loaded.length > 1 ? 2 : self.state.cols;
			var maxRows = loaded.length > 2 ? 1 : loaded.length > 1 ? 2 : self.state.rows;
			loaded.forEach(function (entry) {
				var item = {};
				self.setArtwork(item, entry);
				if (lone) {
					self.fitGridTo(item);
				} else {
					self.placeNew(item, maxCols, maxRows);
				}
				self.items.push(item);
				self.item = item;
			});
			self.selectItem(self.item);
		});
	};

	/** Swap the artwork of the selected image ("Change image"). */
	MichiApp.prototype.replaceFile = function (files) {
		var self = this;
		var page = this.page;
		var item = this.item;
		this.readImages(files, function (loaded) {
			if (self.pages.indexOf(page) < 0 || page.items.indexOf(item) < 0) {
				return; // removed while the file was loading
			}
			self.page = page;
			if (self.items.length === 1) {
				self.setArtwork(item, loaded[0]);
				self.fitGridTo(item);
			} else {
				// Keep the layout: the new artwork fills the old one's space.
				var frame = self.frameRect(item);
				self.setArtwork(item, loaded[0]);
				self.coverRect(item, frame);
			}
			self.selectItem(item);
		});
	};

	/** Point an item at new artwork, at true size with no crop or rotation. */
	MichiApp.prototype.setArtwork = function (item, entry) {
		item.name = entry.name;
		item.source = entry.img;
		item.image = entry.img;
		item.rotation = 0;
		item.flipH = false;
		item.zoom = 1;
		item.crop = { l: 0, t: 0, r: 0, b: 0 };
	};

	/** Make `item` the one the zoom, rotate and stacking controls act on. */
	MichiApp.prototype.selectItem = function (item) {
		this.item = item;
		this.state.selectMode = false;
		this.state.selection = null;
		this.refreshItems();
	};

	/** Remove an image; removing a page's last one returns it to the empty state. */
	MichiApp.prototype.removeItem = function (item) {
		var index = this.items.indexOf(item);
		this.items.splice(index, 1);
		this.selectItem(
			item === this.item ? this.items[Math.min(index, this.items.length - 1)] || null : this.item
		);
	};

	/** Switch the editor to a page. */
	MichiApp.prototype.selectPage = function (page) {
		this.page = page;
		this.selectItem(this.item);
	};

	MichiApp.prototype.addPage = function () {
		var page = this.newPage();
		this.pages.push(page);
		this.selectPage(page);
	};

	/** Remove a page. There is always at least one, even if empty. */
	MichiApp.prototype.removePage = function (page) {
		var index = this.pages.indexOf(page);
		this.pages.splice(index, 1);
		if (!this.pages.length) {
			this.pages.push(this.newPage());
		}
		this.selectPage(page === this.page ? this.pages[Math.min(index, this.pages.length - 1)] : this.page);
	};

	/** Sync everything that depends on which pages and images exist. */
	MichiApp.prototype.refreshItems = function () {
		var filled = this.pages.filter(function (page) {
			return page.items.length > 0;
		}).length;
		this.root.classList.toggle('has-image', this.items.length > 0);
		this.root.classList.toggle('has-pages', filled > 0 || this.pages.length > 1);
		this.printButton.disabled = !filled;
		this.printButton.textContent = filled > 1 ? 'Print Tiles (' + filled + ' pages)' : 'Print Tiles';
		this.refreshControlValues();
		this.renderStrip();
		this.renderPreview();
	};

	/** Draw a miniature of the current page. */
	MichiApp.prototype.drawPageThumb = function (canvas) {
		var art = this.artSizeMm();
		var scale = (THUMB_PX * 2) / Math.max(art.w, art.h);
		canvas.width = Math.max(1, Math.round(art.w * scale));
		canvas.height = Math.max(1, Math.round(art.h * scale));
		var ctx = canvas.getContext('2d');
		ctx.fillStyle = EMPTY_COLOR;
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		this.drawImages(ctx, scale, 0, 0);
	};

	/** A thumbnail for every page, plus an "add" button. */
	MichiApp.prototype.renderStrip = function () {
		var self = this;
		this.strip.innerHTML = '';
		this.pages.forEach(function (page, index) {
			var active = page === self.page;
			var label = 'Page ' + (index + 1);
			var thumb = el('canvas', { class: 'mm-thumb-canvas' });
			self.withPage(page, function () {
				this.drawPageThumb(thumb);
			});
			if (active) {
				self.activeThumb = thumb; // renderPreview keeps this one live
			}
			self.strip.appendChild(
				el('div', { class: 'mm-thumb' + (active ? ' is-active' : '') }, [
					el('button', {
						type: 'button',
						class: 'mm-thumb-btn',
						'aria-pressed': active ? 'true' : 'false',
						onClick: function () { self.selectPage(page); }
					}, [thumb, el('span', { class: 'mm-thumb-label', text: label })]),
					el('button', {
						type: 'button',
						class: 'mm-thumb-remove',
						text: '\u00D7',
						title: 'Remove page',
						'aria-label': 'Remove ' + label.toLowerCase(),
						onClick: function () { self.removePage(page); }
					})
				])
			);
		});
		this.strip.appendChild(
			el('button', {
				type: 'button',
				class: 'mm-thumb-add',
				text: '+ Add page',
				title: 'Add another page with its own grid',
				onClick: function () { self.addPage(); }
			})
		);
	};

	/**
	 * The art area in millimeters (the full reassembled print region). This
	 * includes the inter-pocket seam gaps, so the image is mapped continuously
	 * across the whole physical board and pieces stay aligned with each other.
	 */
	MichiApp.prototype.artSizeMm = function () {
		var s = this.state;
		return {
			w: s.cols * this.cellWmm() + Math.max(0, s.cols - 1) * this.vGap(),
			h: s.rows * this.cellHmm() + Math.max(0, s.rows - 1) * this.hGap()
		};
	};

	/** Left/top of a pocket window, in mm (within the trim area). */
	MichiApp.prototype.pocketX = function (col) {
		return col * (this.cellWmm() + this.vGap());
	};
	MichiApp.prototype.pocketY = function (row) {
		return row * (this.cellHmm() + this.hGap());
	};

	/** The mm rectangle of a span/cell {c0,r0,c1,r1}, including internal seam gaps. */
	MichiApp.prototype.pieceRectMm = function (span) {
		return {
			c0: span.c0,
			r0: span.r0,
			c1: span.c1,
			r1: span.r1,
			xMm: this.pocketX(span.c0),
			yMm: this.pocketY(span.r0),
			wMm: (span.c1 - span.c0 + 1) * this.cellWmm() + (span.c1 - span.c0) * this.vGap(),
			hMm: (span.r1 - span.r0 + 1) * this.cellHmm() + (span.r1 - span.r0) * this.hGap()
		};
	};

	/** Index into state.spans for the span covering (col,row), or -1 if uncovered. */
	MichiApp.prototype.spanIndexForCell = function (col, row) {
		var spans = this.activeSpans();
		for (var i = 0; i < spans.length; i++) {
			var sp = spans[i];
			if (col >= sp.c0 && col <= sp.c1 && row >= sp.r0 && row <= sp.r1) {
				return i;
			}
		}
		return -1;
	};

	/**
	 * The full list of printable pieces: one rect per valid span, plus a 1x1
	 * piece for every pocket not covered by a span. Out-of-bounds spans are
	 * skipped defensively.
	 */
	MichiApp.prototype.pieces = function () {
		var s = this.state;
		var self = this;
		var list = [];
		var covered = {};
		this.activeSpans().forEach(function (sp) {
			if (sp.c0 < 0 || sp.r0 < 0 || sp.c1 >= s.cols || sp.r1 >= s.rows || sp.c1 < sp.c0 || sp.r1 < sp.r0) {
				return;
			}
			for (var r = sp.r0; r <= sp.r1; r++) {
				for (var c = sp.c0; c <= sp.c1; c++) {
					covered[c + ',' + r] = true;
				}
			}
			list.push(self.pieceRectMm(sp));
		});
		for (var row = 0; row < s.rows; row++) {
			for (var col = 0; col < s.cols; col++) {
				if (!covered[col + ',' + row]) {
					list.push(self.pieceRectMm({ c0: col, r0: row, c1: col, r1: row }));
				}
			}
		}
		// Sort into reading order (top-to-bottom, then left-to-right) by the
		// piece's top-left pocket, so merged spans keep their grid position
		// instead of jumping to the front because spans are collected first.
		list.sort(function (a, b) {
			return a.r0 - b.r0 || a.c0 - b.c0;
		});
		return list;
	};

	/** Remove any spans, clamp/normalize, used after grid or card changes. */
	MichiApp.prototype.clearSpans = function () {
		this.state.spans = [];
		this.state.selection = null;
	};

	function rectsIntersect(a, b) {
		return !(a.c1 < b.c0 || a.c0 > b.c1 || a.r1 < b.r0 || a.r0 > b.r1);
	}

	/** Toggle pocket selection (for merging) vs moving images. */
	MichiApp.prototype.setSelectMode = function (on) {
		this.state.selectMode = on;
		this.state.selection = null;
		this.renderPreview();
	};

	/** Enable/disable the whole spanning feature (seam gaps + pocket merging). */
	MichiApp.prototype.setSpanEnabled = function (on) {
		this.state.spanEnabled = !!on;
		if (!this.state.spanEnabled) {
			this.state.selectMode = false;
			this.state.selection = null;
		}
		this.syncSpanControls();
		this.renderPreview();
	};

	/** Show or hide the seam-gap and pocket-selection controls. */
	MichiApp.prototype.syncSpanControls = function () {
		var on = this.state.spanEnabled;
		if (this.seamGapField) {
			this.seamGapField.style.display = on ? '' : 'none';
		}
		if (this.spanField) {
			this.spanField.style.display = on ? '' : 'none';
		}
		if (this.spanEnableToggle) {
			this.spanEnableToggle.checked = on;
		}
	};

	/** Merge the current selection into one uncut spanning piece. */
	MichiApp.prototype.mergeSelection = function () {
		var sel = this.state.selection;
		if (!sel) {
			return;
		}
		var single = sel.c0 === sel.c1 && sel.r0 === sel.r1;
		// Drop any existing spans overlapping the selection, then add the new one
		// (unless it is a single pocket, which is just an un-merge).
		this.state.spans = this.state.spans.filter(function (sp) {
			return !rectsIntersect(sp, sel);
		});
		if (!single) {
			this.state.spans.push({ c0: sel.c0, r0: sel.r0, c1: sel.c1, r1: sel.r1 });
		}
		this.state.selection = null;
		this.renderPreview();
	};

	/** Split (un-merge) any spans intersecting the current selection. */
	MichiApp.prototype.splitSelection = function () {
		var sel = this.state.selection;
		if (!sel) {
			return;
		}
		this.state.spans = this.state.spans.filter(function (sp) {
			return !rectsIntersect(sp, sel);
		});
		this.state.selection = null;
		this.renderPreview();
	};

	/** Reflect selection state in the spanning control buttons. */
	MichiApp.prototype.updateSpanControls = function () {
		if (!this.selectToggle) {
			return;
		}
		var on = this.state.selectMode;
		this.selectToggle.classList.toggle('is-active', on);
		this.selectToggle.textContent = on ? 'Done selecting' : 'Select pockets';
		var hasSel = !!this.state.selection;
		this.mergeButton.disabled = !on || !hasSel;
		this.splitButton.disabled = !on || !hasSel;
		var hint;
		if (!on) {
			hint = 'Click "Select pockets", then drag across pockets to merge them into one uncut piece.';
		} else if (!hasSel) {
			hint = 'Drag across two or more pockets in the preview to select them.';
		} else {
			var sel = this.state.selection;
			hint =
				'Selected ' +
				(sel.c1 - sel.c0 + 1) +
				' x ' +
				(sel.r1 - sel.r0 + 1) +
				' pockets. Choose Merge (one piece) or Split (separate again).';
		}
		this.spanHint.textContent = hint;
	};

	/** Keep at least a grabbable sliver of every image on the page. */
	MichiApp.prototype.clampItem = function (item) {
		var page = this.pageRect();
		var f = this.frameRect(item);
		var keepX = Math.min(10, f.w);
		var keepY = Math.min(10, f.h);
		item.cx += Math.max(keepX - f.w, Math.min(page.w - keepX, f.x)) - f.x;
		item.cy += Math.max(keepY - f.h, Math.min(page.h - keepY, f.y)) - f.y;
	};

	/**
	 * Draw every image, bottom to top. `scale` is pixels per mm; (originX,
	 * originY) is the page position, in mm, of the canvas's top-left corner.
	 */
	MichiApp.prototype.drawImages = function (ctx, scale, originX, originY) {
		this.items.forEach(function (item) {
			var r = this.imageRect(item);
			var f = this.frameRect(item);
			ctx.save();
			ctx.beginPath();
			ctx.rect((f.x - originX) * scale, (f.y - originY) * scale, f.w * scale, f.h * scale);
			ctx.clip();
			ctx.drawImage(item.image, (r.x - originX) * scale, (r.y - originY) * scale, r.w * scale, r.h * scale);
			ctx.restore();
		}, this);
	};

	/**
	 * Resize/crop handles for the selected image, as {id, x, y} in mm. The id
	 * names the sides it moves ('tl', 'r', ...). Handles for parts hanging off
	 * the page are pulled back in so they can still be reached.
	 */
	MichiApp.prototype.handles = function () {
		var L = this._previewLayout;
		if (!this.item || !L) {
			return [];
		}
		var f = this.frameRect(this.item);
		var page = this.pageRect();
		var pad = (PASTEBOARD_PX - 8) / L.scale;
		var x0 = Math.max(f.x, -pad);
		var y0 = Math.max(f.y, -pad);
		var x1 = Math.min(f.x + f.w, page.w + pad);
		var y1 = Math.min(f.y + f.h, page.h + pad);
		var xm = (x0 + x1) / 2;
		var ym = (y0 + y1) / 2;
		var list = [
			{ id: 'tl', x: x0, y: y0 }, { id: 'tr', x: x1, y: y0 },
			{ id: 'bl', x: x0, y: y1 }, { id: 'br', x: x1, y: y1 }
		];
		// Side handles only where they do not crowd the corners.
		if ((x1 - x0) * L.scale > 50) {
			list.push({ id: 't', x: xm, y: y0 }, { id: 'b', x: xm, y: y1 });
		}
		if ((y1 - y0) * L.scale > 50) {
			list.push({ id: 'l', x: x0, y: ym }, { id: 'r', x: x1, y: ym });
		}
		return list;
	};

	/** Positions (mm) that image edges snap to: pocket edges and other images. */
	MichiApp.prototype.snapLines = function () {
		var xs = [];
		var ys = [];
		for (var c = 0; c < this.state.cols; c++) {
			xs.push(this.pocketX(c), this.pocketX(c) + this.cellWmm());
		}
		for (var r = 0; r < this.state.rows; r++) {
			ys.push(this.pocketY(r), this.pocketY(r) + this.cellHmm());
		}
		this.items.forEach(function (item) {
			if (item !== this.item) {
				var f = this.frameRect(item);
				xs.push(f.x, f.x + f.w);
				ys.push(f.y, f.y + f.h);
			}
		}, this);
		return { x: xs, y: ys };
	};

	/** Offset from whichever of `values` is nearest a line, or null if none is close. */
	function snapDelta(values, lines, tolerance) {
		var best = null;
		values.forEach(function (value) {
			lines.forEach(function (line) {
				var d = line - value;
				if (Math.abs(d) <= tolerance && (best === null || Math.abs(d) < Math.abs(best))) {
					best = d;
				}
			});
		});
		return best;
	}

	/** Apply a drag to the selected image. `drag` is the state at pointerdown. */
	MichiApp.prototype.applyDrag = function (drag, point, snapping) {
		var item = this.item;
		var f = drag.frame;
		var tolerance = snapping ? SNAP_PX / this._previewLayout.scale : -1;
		var lines = this.snapLines();
		var page = this.pageRect();
		var id = drag.handle;

		if (!id) {
			var dx = point.x - drag.start.x;
			var dy = point.y - drag.start.y;
			dx += snapDelta([f.x + dx, f.x + f.w + dx], lines.x, tolerance) ||
				snapDelta([f.x + f.w / 2 + dx], [page.w / 2], tolerance) || 0;
			dy += snapDelta([f.y + dy, f.y + f.h + dy], lines.y, tolerance) ||
				snapDelta([f.y + f.h / 2 + dy], [page.h / 2], tolerance) || 0;
			item.cx = drag.cx + dx;
			item.cy = drag.cy + dy;
			return;
		}

		if (id.length === 1) {
			// Side: crop. The image itself stays still; its edge follows the pointer.
			var horizontal = id === 'l' || id === 'r';
			var img = this.imageRect(item);
			var at = horizontal ? point.x : point.y;
			at += snapDelta([at], horizontal ? lines.x : lines.y, tolerance) || 0;
			var size = horizontal ? img.w : img.h;
			var t = (at - (horizontal ? img.x : img.y)) / size;
			var opposite = { l: 'r', r: 'l', t: 'b', b: 't' }[id];
			var most = Math.max(0, 1 - item.crop[opposite] - MIN_SIDE_MM / size);
			item.crop[id] = Math.max(0, Math.min(most, id === 'l' || id === 't' ? t : 1 - t));
			return;
		}

		// Corner: resize, holding the opposite corner still.
		var left = id.indexOf('l') >= 0;
		var top = id.indexOf('t') >= 0;
		var ax = left ? f.x + f.w : f.x;
		var ay = top ? f.y + f.h : f.y;
		var gx = drag.start.x - ax;
		var gy = drag.start.y - ay;
		var ratio = ((point.x - ax) * gx + (point.y - ay) * gy) / (gx * gx + gy * gy || 1);
		var w = left ? -f.w : f.w;
		var h = top ? -f.h : f.h;
		var sx = snapDelta([ax + w * ratio], lines.x, tolerance);
		var sy = snapDelta([ay + h * ratio], lines.y, tolerance);
		if (sx !== null && (sy === null || Math.abs(sx) <= Math.abs(sy))) {
			ratio += sx / w;
		} else if (sy !== null) {
			ratio += sy / h;
		}
		ratio = Math.max(ratio, MIN_SIDE_MM / Math.min(f.w, f.h));
		item.zoom = clampZoom(drag.zoom * ratio);
		ratio = item.zoom / drag.zoom;
		item.cx = ax + (drag.cx - ax) * ratio;
		item.cy = ay + (drag.cy - ay) * ratio;
	};

	/** A pointer event's position on the page, in mm. */
	MichiApp.prototype.pointFromEvent = function (e) {
		var L = this._previewLayout;
		var rect = this.previewCanvas.getBoundingClientRect();
		var shrink = L.viewW / (rect.width || L.viewW); // CSS may have narrowed the canvas
		return {
			x: ((e.clientX - rect.left) * shrink - L.ox) / L.scale,
			y: ((e.clientY - rect.top) * shrink - L.oy) / L.scale
		};
	};

	/** The pocket {col,row} nearest a pointer event. */
	MichiApp.prototype.cellFromEvent = function (e) {
		var p = this.pointFromEvent(e);
		var col = Math.floor(p.x / (this.cellWmm() + this.vGap()));
		var row = Math.floor(p.y / (this.cellHmm() + this.hGap()));
		return {
			col: Math.max(0, Math.min(this.state.cols - 1, col)),
			row: Math.max(0, Math.min(this.state.rows - 1, row))
		};
	};

	/** The selected image's handle under a pointer event, or null. */
	MichiApp.prototype.handleFromEvent = function (e) {
		var p = this.pointFromEvent(e);
		var reach = (e.pointerType === 'touch' ? 20 : 10) / this._previewLayout.scale;
		var best = null;
		this.handles().forEach(function (h) {
			var d = Math.max(Math.abs(h.x - p.x), Math.abs(h.y - p.y));
			if (d <= reach && (!best || d < best.d)) {
				best = { id: h.id, d: d };
			}
		});
		return best && best.id;
	};

	/** Wire up the preview: select, move, resize and crop images, or pick pockets. */
	MichiApp.prototype.attachDrag = function () {
		var self = this;
		var canvas = this.previewCanvas;
		var drag = null; // state at pointerdown while moving/resizing/cropping
		var startCell = null; // first pocket while selecting pockets
		var cursors = {
			tl: 'nwse-resize', br: 'nwse-resize', tr: 'nesw-resize', bl: 'nesw-resize',
			l: 'ew-resize', r: 'ew-resize', t: 'ns-resize', b: 'ns-resize'
		};

		function updateCursor(e) {
			var handle = self.handleFromEvent(e);
			var p = self.pointFromEvent(e);
			canvas.style.cursor = handle ? cursors[handle] : self.itemAt(p.x, p.y) ? 'move' : 'default';
		}

		canvas.addEventListener('pointerdown', function (e) {
			if (!self.item || e.button > 0) {
				return;
			}
			if (self.state.selectMode) {
				startCell = self.cellFromEvent(e);
				self.state.selection = { c0: startCell.col, r0: startCell.row, c1: startCell.col, r1: startCell.row };
				self.renderPreview();
			} else {
				var point = self.pointFromEvent(e);
				var handle = self.handleFromEvent(e);
				if (!handle) {
					var hit = self.itemAt(point.x, point.y);
					if (!hit) {
						return;
					}
					if (hit !== self.item) {
						self.item = hit;
						self.refreshControlValues();
						self.renderPreview();
					}
				}
				drag = {
					handle: handle,
					start: point,
					frame: self.frameRect(self.item),
					cx: self.item.cx,
					cy: self.item.cy,
					zoom: self.item.zoom
				};
			}
			if (canvas.setPointerCapture) {
				canvas.setPointerCapture(e.pointerId);
			}
			e.preventDefault();
		});

		canvas.addEventListener('pointermove', function (e) {
			if (!self.item) {
				return;
			}
			if (startCell) {
				var cell = self.cellFromEvent(e);
				self.state.selection = {
					c0: Math.min(startCell.col, cell.col),
					r0: Math.min(startCell.row, cell.row),
					c1: Math.max(startCell.col, cell.col),
					r1: Math.max(startCell.row, cell.row)
				};
				self.renderPreview();
			} else if (drag) {
				self.applyDrag(drag, self.pointFromEvent(e), !e.altKey);
				self.refreshControlValues();
				self.renderPreview();
			} else if (self.state.selectMode) {
				canvas.style.cursor = 'crosshair';
			} else {
				updateCursor(e);
			}
		});

		function endDrag() {
			drag = null;
			startCell = null;
		}
		canvas.addEventListener('pointerup', endDrag);
		canvas.addEventListener('pointercancel', endDrag);
	};

	/**
	 * Quality badge. At 100% zoom (or less) the print is at least PRINT_DPI and
	 * crisp. Zooming past 100% upscales the image, lowering the effective DPI;
	 * once it gets low enough we warn that it may look pixelated.
	 */
	MichiApp.prototype.updateQuality = function () {
		var node = this.qualityEl;
		if (!this.item) {
			node.style.display = 'none';
			return;
		}
		node.style.display = '';
		node.innerHTML = '';

		var z = this.item.zoom;
		var dpi = Math.round(PRINT_DPI / z);
		var frame = this.frameRect(this.item);
		var wmm = frame.w;
		var hmm = frame.h;
		var sizeStr =
			this.state.units === 'in'
				? round(wmm / MM_PER_INCH, 2) + ' x ' + round(hmm / MM_PER_INCH, 2) + ' in'
				: Math.round(wmm) + ' x ' + Math.round(hmm) + ' mm';

		var level, detail;
		if (dpi >= 299.5) {
			level = 'good';
			detail = 'Sharp at about ' + dpi + ' DPI. No upscaling.';
		} else if (dpi >= 200) {
			level = 'fair';
			detail = 'About ' + dpi + ' DPI. Slightly enlarged past true size, but should still look fine.';
		} else if (dpi >= 150) {
			level = 'warn';
			detail = 'About ' + dpi + ' DPI. Enlarged past true size; print may look a little soft.';
		} else {
			level = 'low';
			detail = 'About ' + dpi + ' DPI. Enlarged well past true size; this will likely look pixelated. Zoom out to fix.';
		}
		node.className = 'mm-quality mm-quality--' + level;

		node.appendChild(
			el('strong', { text: 'Image at ' + Math.round(z * 100) + '% of true size (' + sizeStr + ' on paper).' })
		);
		node.appendChild(el('span', { class: 'mm-quality-detail', text: detail }));
	};

	MichiApp.prototype.renderPreview = function () {
		var canvas = this.previewCanvas;
		if (!this.item) {
			// Empty state: the dropzone shows (CSS, based on .has-image).
			canvas.style.display = 'none';
			if (this.qualityEl) {
				this.qualityEl.style.display = 'none';
			}
			return;
		}
		canvas.style.display = 'block';

		this.items.forEach(this.clampItem, this);
		this.drawPageThumb(this.activeThumb);

		this.drawPreview(canvas);
		this.previewHint.textContent = this.state.selectMode
			? 'Drag across pockets to select them, then Merge or Split.'
			: 'Drag an image to move it. Pull a corner to resize, or a side to crop. ' +
				'Edges snap to the pockets (hold Alt to turn that off).';
		this.updateSpanControls();
		this.updateQuality();
	};

	/**
	 * Draw the page: every pocket with its art and cut lines, hidden seams
	 * shaded, and the selected image's handles on top.
	 */
	MichiApp.prototype.drawPreview = function (canvas) {
		var s = this.state;
		var art = this.artSizeMm();

		// Leave room for the column stepper beside the page.
		var maxW = Math.max(200, Math.min((this.previewWrap.clientWidth || 560) - 76, 560)) - 2 * PASTEBOARD_PX;
		var maxH = 560;
		var scale = Math.min(maxW / art.w, maxH / art.h); // preview px per mm
		var pageW = art.w * scale;
		var pageH = art.h * scale;
		var ox = PASTEBOARD_PX; // page origin within the canvas
		var oy = PASTEBOARD_PX;
		var viewW = pageW + 2 * ox;
		var viewH = pageH + 2 * oy;

		var dpr = window.devicePixelRatio || 1;
		canvas.width = Math.round(viewW * dpr);
		canvas.height = Math.round(viewH * dpr);
		canvas.style.width = viewW + 'px';

		var ctx = canvas.getContext('2d');
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

		var cellW = this.cellWmm() * scale;
		var cellH = this.cellHmm() * scale;
		var vGapPx = this.vGap() * scale;
		var hGapPx = this.hGap() * scale;

		// Remember the layout so pointer events can map back to the page.
		this._previewLayout = { scale: scale, ox: ox, oy: oy, viewW: viewW };

		var self = this;
		function pocketLeft(col) {
			return ox + col * (cellW + vGapPx);
		}
		function pocketTop(row) {
			return oy + row * (cellH + hGapPx);
		}
		// Pixel rect of a piece/cell rectangle within the preview.
		function pieceRectPx(p) {
			return {
				x: pocketLeft(p.c0),
				y: pocketTop(p.r0),
				w: (p.c1 - p.c0 + 1) * cellW + (p.c1 - p.c0) * vGapPx,
				h: (p.r1 - p.r0 + 1) * cellH + (p.r1 - p.r0) * hGapPx
			};
		}

		var list = this.pieces();

		// Art hanging off the page is faint, since it will not print.
		ctx.save();
		ctx.globalAlpha = 0.25;
		this.drawImages(ctx, scale, -ox / scale, -oy / scale);
		ctx.restore();

		// Pockets: white paper where there is art, gray where nothing prints.
		ctx.fillStyle = EMPTY_COLOR;
		ctx.fillRect(ox, oy, pageW, pageH);
		ctx.fillStyle = '#ffffff';
		list.forEach(function (p) {
			if (self.hasImage(p)) {
				var r = pieceRectPx(p);
				ctx.fillRect(r.x, r.y, r.w, r.h);
			}
		});
		ctx.save();
		ctx.beginPath();
		ctx.rect(ox, oy, pageW, pageH);
		ctx.clip();
		this.drawImages(ctx, scale, -ox / scale, -oy / scale);
		ctx.restore();

		var col, row;

		// Shade seam gaps that fall BETWEEN separate pieces (these are trimmed
		// off / discarded). Gaps interior to a spanning piece are left showing
		// the image, since that art prints continuously behind the pocket seam.
		if ((vGapPx > 0.5 || hGapPx > 0.5)) {
			ctx.save();
			ctx.fillStyle = 'rgba(120,120,120,0.30)';
			// Vertical seam segments (between columns), per row.
			for (row = 0; row < s.rows; row++) {
				for (col = 0; col < s.cols - 1; col++) {
					var interiorV =
						self.spanIndexForCell(col, row) === self.spanIndexForCell(col + 1, row) &&
						self.spanIndexForCell(col, row) >= 0;
					if (!interiorV && vGapPx > 0.5) {
						ctx.fillRect(pocketLeft(col) + cellW, pocketTop(row), vGapPx, cellH);
					}
				}
			}
			// Horizontal seam segments (between rows), per column.
			for (row = 0; row < s.rows - 1; row++) {
				for (col = 0; col < s.cols; col++) {
					var interiorH =
						self.spanIndexForCell(col, row) === self.spanIndexForCell(col, row + 1) &&
						self.spanIndexForCell(col, row) >= 0;
					if (!interiorH && hGapPx > 0.5) {
						ctx.fillRect(pocketLeft(col), pocketTop(row) + cellH, cellW, hGapPx);
					}
				}
			}
			// Corner seam squares (between four pockets).
			for (row = 0; row < s.rows - 1; row++) {
				for (col = 0; col < s.cols - 1; col++) {
					var a = self.spanIndexForCell(col, row);
					var interiorC =
						a >= 0 &&
						a === self.spanIndexForCell(col + 1, row) &&
						a === self.spanIndexForCell(col, row + 1) &&
						a === self.spanIndexForCell(col + 1, row + 1);
					if (!interiorC && vGapPx > 0.5 && hGapPx > 0.5) {
						ctx.fillRect(pocketLeft(col) + cellW, pocketTop(row) + cellH, vGapPx, hGapPx);
					}
				}
			}
			ctx.restore();
		}

		// Solid cut / trim lines: the outer boundary of each piece (no internal
		// lines inside a spanning piece, since you do not cut there).
		if (this.marksVisible()) {
			ctx.setLineDash([]);
			ctx.lineWidth = 1;
			ctx.strokeStyle = this.markColorHex();
			list.forEach(function (p) {
				var r = pieceRectPx(p);
				// Round edges, not sizes, so neighbors share one crisp line.
				var x0 = Math.round(r.x);
				var y0 = Math.round(r.y);
				ctx.strokeRect(x0 + 0.5, y0 + 0.5, Math.round(r.x + r.w) - x0, Math.round(r.y + r.h) - y0);
			});
		}

		if (s.selectMode) {
			// Pockets being chosen for a merge.
			if (s.selection) {
				var sr = pieceRectPx(s.selection);
				ctx.save();
				ctx.fillStyle = 'rgba(37,99,235,0.22)';
				ctx.fillRect(sr.x, sr.y, sr.w, sr.h);
				ctx.setLineDash([5, 3]);
				ctx.strokeStyle = 'rgba(37,99,235,0.95)';
				ctx.lineWidth = 2;
				ctx.strokeRect(sr.x + 1, sr.y + 1, sr.w - 2, sr.h - 2);
				ctx.restore();
			}
			return;
		}

		// Selected image: outline plus round corner (resize) and bar side (crop) handles.
		var f = this.frameRect(this.item);
		ctx.setLineDash([]);
		ctx.strokeStyle = ACCENT;
		ctx.lineWidth = 2;
		ctx.strokeRect(ox + f.x * scale, oy + f.y * scale, f.w * scale, f.h * scale);
		ctx.fillStyle = '#ffffff';
		this.handles().forEach(function (h) {
			var x = ox + h.x * scale;
			var y = oy + h.y * scale;
			ctx.beginPath();
			if (h.id.length === 2) {
				ctx.arc(x, y, 6, 0, Math.PI * 2);
			} else if (h.id === 'l' || h.id === 'r') {
				ctx.rect(x - 3, y - 9, 6, 18);
			} else {
				ctx.rect(x - 9, y - 3, 18, 6);
			}
			ctx.fill();
			ctx.stroke();
		});
	};

	/**
	 * Render one piece canvas at print resolution. The piece is a mm rectangle
	 * (from `pieces()`) which may span multiple pockets; images are drawn from
	 * the same full-grid placement so every piece stays aligned.
	 */
	MichiApp.prototype.renderPieceCanvas = function (piece, drawMarks) {
		var pieceWpx = piece.wMm * PX_PER_MM;
		var pieceHpx = piece.hMm * PX_PER_MM;

		var tileWpx = Math.round(pieceWpx);
		var tileHpx = Math.round(pieceHpx);

		var canvas = document.createElement('canvas');
		canvas.width = tileWpx;
		canvas.height = tileHpx;
		var ctx = canvas.getContext('2d');
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(0, 0, tileWpx, tileHpx);

		this.drawImages(ctx, PX_PER_MM, piece.xMm, piece.yMm);

		// Burn the cut line into the raster itself for print. A CSS-border
		// hairline (0.2mm) renders in "Save as PDF" but most physical printer
		// drivers drop sub-0.25mm vector borders, so the line vanishes on paper.
		// Baking it into the 300-DPI canvas makes it print exactly like the art.
		if (drawMarks && this.marksVisible()) {
			var lw = Math.max(2, Math.round(0.3 * PX_PER_MM)); // ~0.3mm, printer-safe
			ctx.setLineDash([]);
			ctx.lineWidth = lw;
			ctx.strokeStyle = this.markColorHex();
			ctx.strokeRect(lw / 2, lw / 2, tileWpx - lw, tileHpx - lw);
		}

		return canvas;
	};

	/** Add the current page's tiles to the print output. */
	MichiApp.prototype.appendPrintTiles = function () {
		this.items.forEach(this.clampItem, this); // card size may have changed since editing

		// One printed tile per piece. Spanning pieces print as a single uncut
		// strip; the seam-gap region inside them is printed but hides behind the
		// pocket divider, keeping the art continuous across the windows.
		this.pieces().forEach(function (piece) {
			if (!this.hasImage(piece)) {
				return; // empty pocket: nothing to cut out
			}
			// Cut line is baked into the canvas raster (see renderPieceCanvas)
			// so it survives physical printer drivers that drop CSS hairlines.
			var canvas = this.renderPieceCanvas(piece, true);
			canvas.className = 'mm-tile-canvas';
			canvas.style.width = piece.wMm + 'mm';
			canvas.style.height = piece.hMm + 'mm';
			canvas.style.left = '0mm';
			canvas.style.top = '0mm';

			this.printRoot.appendChild(
				el('div', {
					class: 'mm-tile',
					style: 'width:' + piece.wMm + 'mm;height:' + piece.hMm + 'mm;'
				}, [canvas])
			);
		}, this);
	};

	MichiApp.prototype.print = function () {
		// Tiles from every page go into one continuous flow, so a new page starts
		// right after the previous one and shares its sheet of paper if it fits.
		this.printRoot.innerHTML = '';
		this.pages.forEach(function (page) {
			this.withPage(page, this.appendPrintTiles);
		}, this);

		var cleanup = function () {
			window.removeEventListener('afterprint', cleanup);
		};
		window.addEventListener('afterprint', cleanup);
		window.print();
	};

	function init() {
		var nodes = document.querySelectorAll('.michi-method');
		Array.prototype.forEach.call(nodes, function (node) {
			if (node._michiInit) {
				return;
			}
			node._michiInit = true;
			try {
				new MichiApp(node);
			} catch (err) {
				if (window.console && window.console.error) {
					window.console.error('Michi Method init failed', err);
				}
			}
		});
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	} else {
		init();
	}
})();
