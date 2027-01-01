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
	var AUTO_GRID = 3; // Widest block an image gets by default (one binder page).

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

	/**
	 * Where the image sits on the grid, in millimeters. At zoom 1 the image is
	 * shown at its true size: one source pixel maps to one print pixel at
	 * PRINT_DPI, which is the largest size that never upscales. Zoom only goes
	 * below 1, so the print is always at least PRINT_DPI (no pixelation).
	 */
	function placementMm(artWmm, artHmm, imgW, imgH, zoom, offsetXmm, offsetYmm) {
		var dW = (imgW / PX_PER_MM) * zoom;
		var dH = (imgH / PX_PER_MM) * zoom;
		return {
			dW: dW,
			dH: dH,
			dx: (artWmm - dW) / 2 + (offsetXmm || 0),
			dy: (artHmm - dH) / 2 + (offsetYmm || 0)
		};
	}

	function clampZoom(zoom) {
		return Math.max(0.1, Math.min(4, zoom));
	}

	function MichiApp(root) {
		this.root = root;
		// Each page has its own grid, merged pockets and images:
		// {cols, rows, spans, items, item (the selected one)}.
		// An item is {name, source, image, area, zoom, rotation, flipH, offsetX,
		// offsetY, z}. `image` is `source` with rotation/mirror applied, `area` is
		// the block of pockets it fills ({c0,r0,c1,r1} inclusive), and offsets pan
		// it within that block, in mm. Higher z is drawn on top.
		this.pages = [this.newPage()];
		this.page = this.pages[0]; // the page being edited
		this.topZ = 0;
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
			selectMode: null, // 'merge' or 'place': dragging selects pockets instead of panning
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
		this.zoomInput = el('input', { type: 'range', min: '10', max: '400', step: '1', class: 'mm-range' });
		this.zoomValue = el('span', { class: 'mm-range-value' });
		this.zoomInput.addEventListener('input', function () {
			var pct = parseInt(self.zoomInput.value, 10) || 100;
			if (self.item) {
				self.item.zoom = clampZoom(pct / 100);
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
		this.colMinus = el('button', { type: 'button', class: 'mm-step-btn', text: '\u2212', onClick: function () { self.nudgeGrid(-1, 0); } });
		this.rowMinus = el('button', { type: 'button', class: 'mm-step-btn', text: '\u2212', onClick: function () { self.nudgeGrid(0, -1); } });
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

		this.previewHint = el('div', { class: 'mm-preview-hint', text: 'Drag the image to reposition it within the grid.' });

		// Choose which block of pockets the selected image fills.
		this.placeButton = el('button', {
			type: 'button',
			class: 'mm-span-btn',
			onClick: function () {
				self.setSelectMode(self.state.selectMode === 'place' ? null : 'place');
			}
		});

		this.imageBar = el('div', { class: 'mm-image-bar' }, [
			el('button', { type: 'button', class: 'mm-span-btn', text: '+ Add images', onClick: function () { self.fileInput.click(); } }),
			this.placeButton,
			el('button', { type: 'button', class: 'mm-span-btn', text: 'Remove image', onClick: function () { self.removeItem(self.item); } })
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
				self.setSelectMode(self.state.selectMode === 'merge' ? null : 'merge');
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

	/**
	 * A sensible block of pockets for an image, from its true (100%) print size:
	 * how many cards it naturally covers at PRINT_DPI, capped at 3x3.
	 */
	MichiApp.prototype.naturalSize = function (image) {
		var cols = Math.round(image.width / PX_PER_MM / this.cellWmm());
		var rows = Math.round(image.height / PX_PER_MM / this.cellHmm());
		return {
			cols: Math.max(1, Math.min(AUTO_GRID, cols || 1)),
			rows: Math.max(1, Math.min(AUTO_GRID, rows || 1))
		};
	};

	/** Size the grid to a lone image and let it fill every pocket. */
	MichiApp.prototype.fitGridTo = function (item) {
		var size = this.naturalSize(item.image);
		this.state.cols = size.cols;
		this.state.rows = size.rows;
		this.clearSpans();
		item.area = this.fullArea();
	};

	MichiApp.prototype.fullArea = function () {
		return { c0: 0, r0: 0, c1: this.state.cols - 1, r1: this.state.rows - 1 };
	};

	/** True when `item` is the only image and it fills the whole grid. */
	MichiApp.prototype.ownsGrid = function (item) {
		var a = item.area;
		return (
			this.items.length === 1 && this.items[0] === item &&
			a.c0 === 0 && a.r0 === 0 && a.c1 === this.state.cols - 1 && a.r1 === this.state.rows - 1
		);
	};

	/**
	 * Find pockets for a new image: a free block of its natural size, else new
	 * columns (up to a binder page wide), else new rows, else any free pocket.
	 * Returns null when the grid is full.
	 */
	MichiApp.prototype.findArea = function (image) {
		var s = this.state;
		var self = this;
		var size = this.naturalSize(image);

		function block(c, r, cols, rows) {
			return { c0: c, r0: r, c1: c + cols - 1, r1: r + rows - 1 };
		}
		function firstFree(cols, rows) {
			for (var r = 0; r + rows <= s.rows; r++) {
				for (var c = 0; c + cols <= s.cols; c++) {
					var area = block(c, r, cols, rows);
					if (!self.hasImage(area)) {
						return area;
					}
				}
			}
			return null;
		}

		var area = firstFree(size.cols, size.rows);
		if (!area && s.cols + size.cols <= AUTO_GRID) {
			area = block(s.cols, 0, size.cols, size.rows);
		} else if (!area && s.rows + size.rows <= MAX_GRID) {
			area = block(0, s.rows, size.cols, size.rows);
		}
		area = area || firstFree(1, 1);
		if (area) {
			s.cols = Math.max(s.cols, area.c1 + 1);
			s.rows = Math.max(s.rows, area.r1 + 1);
		}
		return area;
	};

	/** Whether any image covers part of a pocket rectangle. */
	MichiApp.prototype.hasImage = function (rect) {
		return this.items.some(function (item) {
			return rectsIntersect(item.area, rect);
		});
	};

	/** Images from bottom to top. */
	MichiApp.prototype.paintOrder = function () {
		return this.items.slice().sort(function (a, b) {
			return a.z - b.z;
		});
	};

	/** The image showing in a pocket, or null if the pocket is empty. */
	MichiApp.prototype.itemAt = function (col, row) {
		var cell = { c0: col, r0: row, c1: col, r1: row };
		return this.paintOrder().filter(function (item) {
			return rectsIntersect(item.area, cell);
		}).pop() || null;
	};

	/** Whether any pocket shows this image (it may be covered by others). */
	MichiApp.prototype.isVisible = function (item) {
		for (var r = item.area.r0; r <= item.area.r1; r++) {
			for (var c = item.area.c0; c <= item.area.c1; c++) {
				if (this.itemAt(c, r) === item) {
					return true;
				}
			}
		}
		return false;
	};

	/**
	 * Move an image to a block of pockets, scaled to cover it. An image that
	 * ends up completely covered trades places with it, or failing that moves
	 * to the next free pockets, so nothing becomes impossible to select.
	 */
	MichiApp.prototype.placeItem = function (item, area) {
		var vacated = item.area;
		item.area = area;
		item.z = ++this.topZ;
		this.fillArea(item);
		this.items.forEach(function (other) {
			if (this.isVisible(other)) {
				return;
			}
			var covered = other.area;
			other.area = vacated;
			if (!this.isVisible(other)) {
				other.area = covered;
				other.area = this.findArea(other.image) || covered;
			}
			this.fillArea(other);
		}, this);
	};

	/** Zoom and center an image so it just covers its block of pockets. */
	MichiApp.prototype.fillArea = function (item) {
		var rect = this.pieceRectMm(item.area);
		item.zoom = clampZoom(Math.max(
			(rect.wMm * PX_PER_MM) / item.image.width,
			(rect.hMm * PX_PER_MM) / item.image.height
		));
		item.offsetX = 0;
		item.offsetY = 0;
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
		this.item.rotation = (this.item.rotation + dir * 90 + 360) % 360;
		this.item.image = this.buildTransformedImage(this.item);
		this.item.offsetX = 0;
		this.item.offsetY = 0;
		this.renderStrip();
		this.renderPreview();
	};

	/** Mirror the image left-to-right. */
	MichiApp.prototype.flip = function () {
		if (!this.item) {
			return;
		}
		this.item.flipH = !this.item.flipH;
		this.item.image = this.buildTransformedImage(this.item);
		this.item.offsetX = 0;
		this.item.offsetY = 0;
		this.renderStrip();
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

	/** Whether the last column/row can go without losing an image entirely. */
	MichiApp.prototype.canShrink = function (dCols, dRows) {
		var cols = this.state.cols - dCols;
		var rows = this.state.rows - dRows;
		return cols >= 1 && rows >= 1 && this.items.every(function (item) {
			return item.area.c0 < cols && item.area.r0 < rows;
		});
	};

	/** Add or remove columns/rows from the grid (clamped to 1..MAX_GRID). */
	MichiApp.prototype.nudgeGrid = function (dCols, dRows) {
		var s = this.state;
		if ((dCols < 0 || dRows < 0) && !this.canShrink(-dCols, -dRows)) {
			return;
		}
		// A lone image that fills the grid keeps filling it. Otherwise images
		// stay put: new pockets start empty, and removed ones are cropped off.
		var follow = this.item && this.ownsGrid(this.item);
		s.cols = Math.max(1, Math.min(MAX_GRID, s.cols + dCols));
		s.rows = Math.max(1, Math.min(MAX_GRID, s.rows + dRows));
		if (follow) {
			this.item.area = this.fullArea();
		} else {
			this.items.forEach(function (item) {
				item.area.c1 = Math.min(item.area.c1, s.cols - 1);
				item.area.r1 = Math.min(item.area.r1, s.rows - 1);
			});
		}
		this.clearSpans(); // pocket indices change with the grid
		this.refreshControlValues();
		this.renderPreview();
	};

	MichiApp.prototype.refreshControlValues = function () {
		this.colStepValue.textContent = this.state.cols;
		this.rowStepValue.textContent = this.state.rows;
		this.colMinus.disabled = !this.canShrink(1, 0);
		this.rowMinus.disabled = !this.canShrink(0, 1);
		this.colMinus.title = this.colMinus.disabled && this.state.cols > 1
			? 'Move or remove the image in the last column first' : 'Remove column';
		this.rowMinus.title = this.rowMinus.disabled && this.state.rows > 1
			? 'Move or remove the image in the last row first' : 'Remove row';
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
			var firstNew = null;
			var noRoom = [];
			loaded.forEach(function (entry) {
				var item = { zoom: 1, z: ++self.topZ };
				self.setArtwork(item, entry);
				if (!self.items.length) {
					self.fitGridTo(item);
				} else {
					item.area = self.findArea(item.image);
				}
				if (!item.area) {
					noRoom.push(entry.name);
					return;
				}
				self.items.push(item);
				firstNew = firstNew || item;
			});
			self.selectItem(firstNew || self.item);
			if (noRoom.length) {
				window.alert('No room left on this page for: ' + noRoom.join(', '));
			}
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
			self.setArtwork(item, loaded[0]);
			if (self.ownsGrid(item)) {
				self.fitGridTo(item);
			} else {
				self.fillArea(item);
			}
			self.selectItem(item);
		});
	};

	/** Point an item at new artwork and reset its orientation and position. */
	MichiApp.prototype.setArtwork = function (item, entry) {
		item.name = entry.name;
		item.source = entry.img;
		item.image = entry.img;
		item.rotation = 0;
		item.flipH = false;
		item.offsetX = 0;
		item.offsetY = 0;
	};

	/** Make `item` the one the zoom, rotate and placement controls act on. */
	MichiApp.prototype.selectItem = function (item) {
		this.item = item;
		this.state.selectMode = null;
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

	/** Set the pocket-selection mode: 'merge', 'place', or null for panning. */
	MichiApp.prototype.setSelectMode = function (mode) {
		this.state.selectMode = mode;
		this.state.selection = null;
		// renderPreview shows the assembled grid while selecting (needed to pick
		// pockets) and the per-card view otherwise.
		this.renderPreview();
	};

	/** Enable/disable the whole spanning feature (seam gaps + pocket merging). */
	MichiApp.prototype.setSpanEnabled = function (on) {
		this.state.spanEnabled = !!on;
		if (!this.state.spanEnabled) {
			this.state.selectMode = null;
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
		var on = this.state.selectMode === 'merge';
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

	/**
	 * Clamp an image's pan offset so it keeps covering its block of pockets
	 * (when larger) or stays within it (when smaller).
	 */
	MichiApp.prototype.clampOffset = function (item) {
		var rect = this.pieceRectMm(item.area);
		var place = placementMm(rect.wMm, rect.hMm, item.image.width, item.image.height, item.zoom, 0, 0);
		var maxX = Math.abs(place.dW - rect.wMm) / 2;
		var maxY = Math.abs(place.dH - rect.hMm) / 2;
		item.offsetX = Math.max(-maxX, Math.min(maxX, item.offsetX));
		item.offsetY = Math.max(-maxY, Math.min(maxY, item.offsetY));
	};

	/**
	 * Draw every image, each cropped to its block of pockets. `scale` is pixels
	 * per mm; (originX, originY) is the grid position, in mm, of the canvas's
	 * top-left corner.
	 */
	MichiApp.prototype.drawImages = function (ctx, scale, originX, originY) {
		this.paintOrder().forEach(function (item) {
			var rect = this.pieceRectMm(item.area);
			var pm = placementMm(
				rect.wMm, rect.hMm, item.image.width, item.image.height, item.zoom, item.offsetX, item.offsetY
			);
			var x = (rect.xMm - originX) * scale;
			var y = (rect.yMm - originY) * scale;
			ctx.save();
			ctx.beginPath();
			ctx.rect(x, y, rect.wMm * scale, rect.hMm * scale);
			ctx.clip();
			ctx.drawImage(item.image, x + pm.dx * scale, y + pm.dy * scale, pm.dW * scale, pm.dH * scale);
			ctx.restore();
		}, this);
	};

	/** Outline the selected image's pockets, when there is more than one image. */
	MichiApp.prototype.drawActiveOutline = function (ctx, scale) {
		if (this.items.length < 2) {
			return;
		}
		var rect = this.pieceRectMm(this.item.area);
		ctx.save();
		ctx.setLineDash([]);
		ctx.lineWidth = 3;
		ctx.strokeStyle = '#2f8fe0';
		ctx.strokeRect(rect.xMm * scale + 1.5, rect.yMm * scale + 1.5, rect.wMm * scale - 3, rect.hMm * scale - 3);
		ctx.restore();
	};

	/**
	 * Make the preview canvas draggable to pan the image within the grid.
	 */
	/** Map a pointer event to a pocket {col,row} using the assembled layout. */
	MichiApp.prototype.cellFromEvent = function (e) {
		var L = this._previewLayout;
		if (!L || !L.canvas) {
			return null;
		}
		var rect = L.canvas.getBoundingClientRect();
		var pitchX = L.cellW + L.vGapPx;
		var pitchY = L.cellH + L.hGapPx;
		var col = Math.floor((e.clientX - rect.left - L.ox) / pitchX);
		var row = Math.floor((e.clientY - rect.top - L.oy) / pitchY);
		col = Math.max(0, Math.min(L.cols - 1, col));
		row = Math.max(0, Math.min(L.rows - 1, row));
		return { col: col, row: row };
	};

	MichiApp.prototype.attachDrag = function () {
		var self = this;
		var mode = null; // 'pan' or 'select'
		var lastX = 0;
		var lastY = 0;
		var startCell = null;
		var canvas = this.previewCanvas;

		canvas.addEventListener('pointerdown', function (e) {
			if (!self.item) {
				return;
			}
			if (self.state.selectMode) {
				var cell = self.cellFromEvent(e);
				if (!cell) {
					return;
				}
				mode = 'select';
				startCell = cell;
				self.state.selection = { c0: cell.col, r0: cell.row, c1: cell.col, r1: cell.row };
				self.renderPreview();
			} else {
				// Grab whichever image is under the pointer, selecting it first.
				var hit = self.cellFromEvent(e);
				var target = hit && self.itemAt(hit.col, hit.row);
				if (!target) {
					return;
				}
				if (target !== self.item) {
					self.selectItem(target);
				}
				mode = 'pan';
				lastX = e.clientX;
				lastY = e.clientY;
				canvas.classList.add('is-dragging');
			}
			if (canvas.setPointerCapture) {
				canvas.setPointerCapture(e.pointerId);
			}
			e.preventDefault();
		});

		canvas.addEventListener('pointermove', function (e) {
			if (!mode || !self.item) {
				return;
			}
			if (mode === 'select') {
				var cell = self.cellFromEvent(e);
				if (!cell || !startCell) {
					return;
				}
				self.state.selection = {
					c0: Math.min(startCell.col, cell.col),
					r0: Math.min(startCell.row, cell.row),
					c1: Math.max(startCell.col, cell.col),
					r1: Math.max(startCell.row, cell.row)
				};
				self.renderPreview();
			} else {
				var ppm = self._previewPxPerMm || 1;
				self.item.offsetX += (e.clientX - lastX) / ppm;
				self.item.offsetY += (e.clientY - lastY) / ppm;
				lastX = e.clientX;
				lastY = e.clientY;
				self.renderPreview();
			}
		});

		function endDrag(e) {
			if (mode) {
				if (self.state.selectMode === 'place') {
					// Releasing the drag is the whole gesture; no confirm step.
					if (e.type === 'pointerup' && self.state.selection) {
						self.placeItem(self.item, self.state.selection);
					}
					self.setSelectMode(null);
					self.refreshControlValues();
				}
				mode = null;
				startCell = null;
				canvas.classList.remove('is-dragging');
				self.renderPreview();
			}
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
		var wmm = (this.item.image.width / PX_PER_MM) * z;
		var hmm = (this.item.image.height / PX_PER_MM) * z;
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

		this.items.forEach(this.clampOffset, this);
		this.drawPageThumb(this.activeThumb);

		// Per-card is the only preview, except while selecting pockets to span,
		// which needs the assembled grid to pick from.
		if (this.state.selectMode) {
			this.renderAssembledPreview(canvas);
		} else {
			this.renderExplodedPreview(canvas);
		}

		canvas.classList.toggle('is-selecting', !!this.state.selectMode);
		if (this.previewHint) {
			var hint = 'Drag the image to reposition it within the grid.';
			if (this.state.selectMode === 'merge') {
				hint = 'Drag across pockets to select them, then Merge or Split.';
			} else if (this.state.selectMode === 'place') {
				hint = 'Drag across the pockets "' + this.item.name + '" should fill.';
			} else if (this.items.length > 1) {
				hint = 'Click an image to select it, or drag it to reposition it within its pockets.';
			}
			this.previewHint.textContent = hint;
		}
		this.placeButton.textContent = this.state.selectMode === 'place' ? 'Cancel' : 'Choose pockets for this image';
		this.placeButton.classList.toggle('is-active', this.state.selectMode === 'place');
		this.updateSpanControls();
		this.updateQuality();
	};

	MichiApp.prototype.renderAssembledPreview = function (canvas) {
		var s = this.state;
		var art = this.artSizeMm();
		var outerAspect = art.w / art.h;

		var maxW = Math.min(this.previewWrap.clientWidth || 480, 560);
		if (maxW < 200) {
			maxW = 480;
		}
		var viewW = maxW;
		var viewH = viewW / outerAspect;
		var maxH = 520;
		if (viewH > maxH) {
			viewH = maxH;
			viewW = viewH * outerAspect;
		}

		var dpr = window.devicePixelRatio || 1;
		canvas.width = Math.round(viewW * dpr);
		canvas.height = Math.round(viewH * dpr);
		canvas.style.width = viewW + 'px';
		canvas.style.height = viewH + 'px';

		var ctx = canvas.getContext('2d');
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, viewW, viewH);

		var scale = viewW / art.w; // preview px per mm
		this._previewPxPerMm = scale;
		var cellW = this.cellWmm() * scale;
		var cellH = this.cellHmm() * scale;
		var vGapPx = this.vGap() * scale;
		var hGapPx = this.hGap() * scale;
		var ox = 0; // trim-area origin within the canvas
		var oy = 0;

		// Remember the layout so pointer events can map to pocket indices.
		this._previewLayout = {
			canvas: canvas,
			ox: ox,
			oy: oy,
			cellW: cellW,
			cellH: cellH,
			vGapPx: vGapPx,
			hGapPx: hGapPx,
			cols: s.cols,
			rows: s.rows
		};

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

		// Background + images.
		ctx.fillStyle = '#ffffff';
		ctx.fillRect(0, 0, viewW, viewH);
		this.drawImages(ctx, scale, 0, 0);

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

		var list = this.pieces();

		// Solid cut / trim lines: the outer boundary of each piece (no internal
		// lines inside a spanning piece, since you do not cut there).
		if (this.marksVisible()) {
			ctx.setLineDash([]);
			ctx.lineWidth = 1;
			ctx.strokeStyle = this.markColorHex();
			list.forEach(function (p) {
				var r = pieceRectPx(p);
				ctx.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.w) - 1, Math.round(r.h) - 1);
			});
		}

		// Selection highlight while choosing pockets to merge.
		if (s.selectMode && s.selection) {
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
	};

	/**
	 * Per-card preview: cards are laid out on the grid with cut lines marking
	 * each card boundary. With spanning off the cards sit edge-to-edge so the
	 * art reads as one connected picture; with spanning on a visual gap is kept
	 * to distinguish merged pockets and the hidden seam.
	 */
	MichiApp.prototype.renderExplodedPreview = function (canvas) {
		var s = this.state;

		// Lay pieces out on the actual grid: every piece keeps its column/row
		// position, and a merged span simply fills its block (the gap between
		// the merged cells is filled in with the continuous art).
		//
		// The gap between cards matches the real layout: with spanning off both
		// gaps are 0 (vGap/hGap return 0) so the cards sit edge-to-edge and the
		// art reads as one connected picture. With spanning on, the gaps equal
		// the user's Pocket seam gap (vGap between columns, hGap between rows),
		// so the preview's white gaps reflect the actual seam width.
		var unitWmm = this.cellWmm();
		var unitHmm = this.cellHmm();
		var gapXmm = this.vGap();
		var gapYmm = this.hGap();
		var totalWmm = s.cols * unitWmm + Math.max(0, s.cols - 1) * gapXmm;
		var totalHmm = s.rows * unitHmm + Math.max(0, s.rows - 1) * gapYmm;

		var list = this.pieces();
		var layout = list.map(function (p) {
			var span = p.c1 - p.c0;
			var down = p.r1 - p.r0;
			return {
				p: p,
				x: p.c0 * (unitWmm + gapXmm),
				y: p.r0 * (unitHmm + gapYmm),
				tw: (span + 1) * unitWmm + span * gapXmm,
				th: (down + 1) * unitHmm + down * gapYmm
			};
		});
		if (totalWmm <= 0) {
			totalWmm = unitWmm;
		}
		if (totalHmm <= 0) {
			totalHmm = unitHmm;
		}

		var maxW = Math.min(this.previewWrap.clientWidth || 480, 560);
		if (maxW < 200) {
			maxW = 480;
		}
		var scale = maxW / totalWmm;
		var viewW = maxW;
		var viewH = totalHmm * scale;
		var maxH = 520;
		if (viewH > maxH) {
			scale = maxH / totalHmm;
			viewH = maxH;
			viewW = totalWmm * scale;
		}

		var dpr = window.devicePixelRatio || 1;
		canvas.width = Math.round(viewW * dpr);
		canvas.height = Math.round(viewH * dpr);
		canvas.style.width = viewW + 'px';
		canvas.style.height = viewH + 'px';
		var ctx = canvas.getContext('2d');
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, viewW, viewH);

		// Remember the layout so a click can find the image under it.
		this._previewLayout = {
			canvas: canvas,
			ox: 0,
			oy: 0,
			cellW: unitWmm * scale,
			cellH: unitHmm * scale,
			vGapPx: gapXmm * scale,
			hGapPx: gapYmm * scale,
			cols: s.cols,
			rows: s.rows
		};
		this._previewPxPerMm = scale;
		var markColor = this.markColorHex();
		var showMarks = this.marksVisible();

		layout.forEach(function (item) {
			var p = item.p;
			var tx = item.x * scale;
			var ty = item.y * scale;

			var contentX = tx;
			var contentY = ty;
			var cardWpx = item.tw * scale;
			var cardHpx = item.th * scale;

			if (this.hasImage(p)) {
				var pieceCanvas = this.renderPieceCanvas(p);
				ctx.fillStyle = '#ffffff';
				ctx.fillRect(contentX, contentY, cardWpx, cardHpx);
				ctx.drawImage(pieceCanvas, contentX, contentY, cardWpx, cardHpx);
			} else {
				// Gray = empty pocket, which is not printed.
				ctx.fillStyle = EMPTY_COLOR;
				ctx.fillRect(contentX, contentY, cardWpx, cardHpx);
			}

			var cardX = contentX;
			var cardY = contentY;

			// Piece boundary = the cut line (outer edge only). Stroke on the exact
			// integer boundary so connected cards (no gap) share one crisp divider
			// instead of two lines 1px apart, and gapped cards stay crisp too.
			if (showMarks) {
				ctx.setLineDash([]);
				ctx.lineWidth = 1;
				ctx.strokeStyle = markColor;
				ctx.strokeRect(Math.round(cardX) + 0.5, Math.round(cardY) + 0.5, Math.round(cardWpx), Math.round(cardHpx));
			}
		}, this);
		this.drawActiveOutline(ctx, scale);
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
		this.items.forEach(this.clampOffset, this); // card size may have changed since editing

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
