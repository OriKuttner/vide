/**
 * editor.component.ts - Monaco code editor, tabs view, syntax highlighting, and live previews
 * Part of Vector IDE
 * Written by: Ori Kuttner and Shira (Antigravity agent)
 */

import {
	Component,
	ElementRef,
	ViewChild,
	OnInit,
	AfterViewInit,
	OnDestroy,
	effect,
	inject,
	output,
	signal,
	computed,
	untracked,
	HostListener,
} from '@angular/core';
import * as monaco from 'monaco-editor';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { marked } from 'marked';
import { WorkspaceService, isTauriApp } from '../../services/workspace.service';
import { invoke } from '@tauri-apps/api/core';
import { InlineCompletionService } from '../../services/inline-completion.service';
import { SymbolNavigationService } from '../../services/symbol-navigation.service';
import { AiService } from '../../services/ai.service';
import { ThemeService } from '../../services/theme.service';
import { ZoomService } from '../../services/zoom.service';
import { NavigationHistoryService } from '../../services/navigation-history.service';
import { CodeFormattingService } from '../../services/code-formatting.service';
import { EditorConfigService } from '../../services/editor-config.service';
// @ts-ignore
import { MenuRegistry, MenuId } from 'monaco-editor/platform/actions/common/actions.js';
import { registerOmniFlux } from '../../languages/omniflux.language';
import { registerPhpLanguageEnhancements } from '../../languages/php.language';
import { registerAllLanguageSnippets } from '../../languages/snippets.registry';
import {
	WorkspaceFile,
	isImageFile,
	detectLanguage,
	isMarkdownFile,
	isHtmlFile,
	isPreviewableFile,
	isBinaryFile,
	getImageMimeType,
} from '../../models/file.model';

@Component({
	selector: 'app-editor',
	standalone: true,
	templateUrl: './editor.component.html',
	styleUrl: './editor.component.scss',
})
export class EditorComponent implements OnInit, AfterViewInit, OnDestroy {
	@ViewChild('editorContainer', { static: true })
	private editorContainer!: ElementRef<HTMLDivElement>;

	@ViewChild('diffContainer', { static: true })
	private diffContainer!: ElementRef<HTMLDivElement>;

	@ViewChild('markdownBody')
	private markdownBodyRef?: ElementRef<HTMLDivElement>;

	@ViewChild('htmlPreviewIframe')
	private htmlPreviewIframeRef?: ElementRef<HTMLIFrameElement>;

	@ViewChild('previewFindInput')
	private previewFindInputRef?: ElementRef<HTMLInputElement>;

	@ViewChild('hexFindInput')
	private hexFindInputRef?: ElementRef<HTMLInputElement>;

	public workspaceService = inject(WorkspaceService);
	public zoomService = inject(ZoomService);
	private inlineCompletionService = inject(InlineCompletionService);
	private symbolNavigationService = inject(SymbolNavigationService);
	public aiService = inject(AiService);
	private themeService = inject(ThemeService);
	public navigationHistoryService = inject(NavigationHistoryService);
	private codeFormattingService = inject(CodeFormattingService);
	public editorConfigService = inject(EditorConfigService);
	private sanitizer = inject(DomSanitizer);

	public readonly cursorChange = output<{ line: number; column: number }>();
	public readonly diffChunkCount = signal<number>(0);
	public readonly currentDiffIndex = signal<number>(0);

	// Preview search state
	public previewFindVisible = signal<boolean>(false);
	public previewFindQuery = '';
	public previewFindMatches: HTMLElement[] = [];
	public previewFindTotal = signal<number>(0);
	public previewFindCurrent = signal<number>(0);

	// Hex Viewer search state
	public hexFindVisible = signal<boolean>(false);
	public hexFindQuery = '';
	public hexMatchIndices = signal<number[]>([]);
	public currentHexMatchPos = signal<number>(0);

	// Markdown & HTML Live Preview state
	public previewSplitPercent = signal<number>(50);
	public isResizingPreview = signal<boolean>(false);

	readonly isCurrentMarkdown = computed(() => {
		const f = this.workspaceService.activeFile();
		return f ? isMarkdownFile(f.name) : false;
	});

	readonly isCurrentHtml = computed(() => {
		const f = this.workspaceService.activeFile();
		return f ? isHtmlFile(f.name, f.language) : false;
	});

	readonly isCurrentPreviewable = computed(() => {
		const f = this.workspaceService.activeFile();
		return f ? isPreviewableFile(f.name, f.language) : false;
	});

	readonly isPreviewActive = computed(() => {
		const mode = this.workspaceService.previewMode();
		return (mode === 'split' || mode === 'full') && this.isCurrentPreviewable();
	});

	readonly isSplitPreview = computed(() => {
		return this.workspaceService.previewMode() === 'split' && this.isCurrentPreviewable();
	});

	readonly isFullPreview = computed(() => {
		return this.workspaceService.previewMode() === 'full' && this.isCurrentPreviewable();
	});

	// Image caching for Markdown preview
	private readonly markdownImageCache = new Map<string, string>();
	private readonly markdownImageVersion = signal<number>(0);
	private readonly pendingMarkdownImages = new Set<string>();

	readonly renderedMarkdownHtml = computed<SafeHtml>(() => {
		if (!this.isPreviewActive() || !this.isCurrentMarkdown()) {
			return '';
		}

		// Re-trigger computed when local images finish loading
		this.markdownImageVersion();

		const f = this.workspaceService.activeFile();
		const rawContent = f?.content ?? '';
		try {
			let parsed = marked.parse(rawContent, {
				async: false,
				gfm: true,
				breaks: false,
			}) as string;

			if (f) {
				parsed = this.resolveMarkdownImages(parsed, f);
			}

			parsed = this.applyRtlToMarkdown(parsed);

			return this.sanitizer.bypassSecurityTrustHtml(parsed);
		} catch (err) {
			console.error('Error parsing markdown:', err);
			return this.sanitizer.bypassSecurityTrustHtml(
				'<div class="preview-error">Failed to parse Markdown</div>',
			);
		}
	});

	/**
	 * Scans HTML for relative/local image src paths and replaces them with cached Base64 / Blob URLs.
	 * Any images not yet in cache are queued for asynchronous loading.
	 */
	private resolveMarkdownImages(html: string, activeFile: WorkspaceFile): string {
		const imgRegex = /<img\b([^>]*?)\bsrc=["']([^"']+)["']([^>]*?)>/gi;
		return html.replace(imgRegex, (match, before, src, after) => {
			// Skip external or already-embedded URLs
			if (/^(https?:|data:|blob:|\/\/)/i.test(src)) {
				return match;
			}

			const cleanSrc = src.trim();
			const cached = this.markdownImageCache.get(cleanSrc);
			if (cached) {
				return `<img${before}src="${cached}"${after}>`;
			}

			if (!this.pendingMarkdownImages.has(cleanSrc)) {
				this.pendingMarkdownImages.add(cleanSrc);
				this.loadMarkdownImage(cleanSrc, activeFile);
			}

			return match;
		});
	}

	/**
	 * Asynchronously loads a local image file and saves its Base64/Blob URL into markdownImageCache
	 */
	private async loadMarkdownImage(src: string, activeFile: WorkspaceFile): Promise<void> {
		try {
			const baseDir = activeFile.path.includes('/')
				? activeFile.path.substring(0, activeFile.path.lastIndexOf('/'))
				: '';
			const resolvedRel = this.resolveRelativeWorkspacePath(baseDir, src);

			let dataUrl = '';
			const isDesktop = isTauriApp();
			const nativeRoot = this.workspaceService.nativeWorkspacePath();

			if (isDesktop && nativeRoot) {
				const fullPath = `${nativeRoot.replace(/[/\\]+$/, '')}/${resolvedRel}`;
				const mime = getImageMimeType(resolvedRel);
				try {
					const b64 = await invoke<string>('read_file_base64', { filePath: fullPath });
					if (b64) {
						dataUrl = `data:${mime};base64,${b64}`;
					}
				} catch (err) {
					console.warn('Failed to load markdown image via Tauri:', fullPath, err);
				}
			} else {
				// Web mode: find in workspace files
				const wsFile = this.workspaceService
					.files()
					.find((f) => f.path === resolvedRel || f.path.endsWith(resolvedRel));
				if (wsFile) {
					if (wsFile.imageUrl) {
						dataUrl = wsFile.imageUrl;
					} else if (wsFile.handle && typeof wsFile.handle.getFile === 'function') {
						const fileObj = await wsFile.handle.getFile();
						dataUrl = URL.createObjectURL(fileObj);
						wsFile.imageUrl = dataUrl;
					} else if (wsFile.rawFile) {
						dataUrl = URL.createObjectURL(wsFile.rawFile);
						wsFile.imageUrl = dataUrl;
					}
				}
			}

			if (dataUrl) {
				this.markdownImageCache.set(src, dataUrl);
				this.markdownImageVersion.update((v) => v + 1);
			}
		} finally {
			this.pendingMarkdownImages.delete(src);
		}
	}

	/**
	 * Resolves relative path against base directory within workspace
	 */
	private resolveRelativeWorkspacePath(baseDir: string, relativePath: string): string {
		const cleanRel = relativePath.trim().replace(/^(\.\/)+/, '');
		if (!baseDir) return cleanRel.replace(/^[/\\]+/, '');
		const parts = baseDir.split(/[/\\]/).filter(Boolean);
		const relParts = cleanRel.split(/[/\\]/);
		for (const part of relParts) {
			if (part === '.' || !part) continue;
			if (part === '..') {
				parts.pop();
			} else {
				parts.push(part);
			}
		}
		return parts.join('/');
	}

	/**
	 * Inspects blocks in rendered markdown and sets dir="rtl" on elements
	 * where Hebrew characters make up more than 30% of the line.
	 */
	private applyRtlToMarkdown(html: string): string {
		if (!html) return html;
		try {
			const parser = new DOMParser();
			const doc = parser.parseFromString(html, 'text/html');

			// Target block elements that contain text content
			const elements = doc.body.querySelectorAll<HTMLElement>(
				'p, h1, h2, h3, h4, h5, h6, li, blockquote, th, td',
			);

			const hebrewRegex = /[\u0590-\u05FF]/g;

			elements.forEach((el) => {
				// Don't modify code blocks or their children
				if (el.closest('pre') || el.closest('.code-block-wrapper')) {
					return;
				}

				// Check text content of this element (trimmed)
				const text = el.textContent?.trim() || '';
				if (!text) return;

				const hebrewMatches = text.match(hebrewRegex);
				const hebrewCount = hebrewMatches ? hebrewMatches.length : 0;
				if (hebrewCount === 0) {
					if (el.parentElement?.closest('[dir="rtl"]')) {
						el.setAttribute('dir', 'ltr');
					}
					return;
				}

				// Calculate ratio of Hebrew characters across the whole line
				// Compare against non-whitespace characters
				const nonWhitespace = text.replace(/\s+/g, '');
				const charRatio = nonWhitespace.length > 0 ? hebrewCount / nonWhitespace.length : 0;

				// Also check ratio of Hebrew letters out of all letters (Hebrew + Latin)
				// so lines with long numbers, timestamps, or symbols don't suppress Hebrew
				const letters = text.replace(/[^a-zA-Z\u0590-\u05FF]/g, '');
				const letterRatio = letters.length > 0 ? hebrewCount / letters.length : 0;

				// If either ratio is greater than 30%, it is considered Hebrew
				if (charRatio > 0.3 || letterRatio > 0.3) {
					el.setAttribute('dir', 'rtl');
				} else if (el.parentElement?.closest('[dir="rtl"]')) {
					el.setAttribute('dir', 'ltr');
				}
			});

			// For lists, if more than 30% of list items are RTL, set dir="rtl" on the list container
			doc.body.querySelectorAll<HTMLUListElement | HTMLOListElement>('ul, ol').forEach((list) => {
				const directItems = Array.from(list.querySelectorAll(':scope > li'));
				if (directItems.length === 0) return;
				const rtlItems = directItems.filter((li) => li.getAttribute('dir') === 'rtl');
				if (rtlItems.length / directItems.length > 0.3) {
					list.setAttribute('dir', 'rtl');
				}
			});

			return doc.body.innerHTML;
		} catch (err) {
			console.error('Failed to apply RTL to markdown:', err);
			return html;
		}
	}

	readonly renderedHtmlDoc = computed<string>(() => {
		if (!this.isPreviewActive() || !this.isCurrentHtml()) {
			return '';
		}
		const f = this.workspaceService.activeFile();
		const rawContent = f?.content ?? '';
		const isDoc = /<!doctype\s+html|<html[\s>]/i.test(rawContent);
		if (isDoc) {
			return rawContent;
		}
		const isDark = this.themeService.currentTheme() === 'dark';
		const bg = isDark ? '#1e1e1e' : '#ffffff';
		const color = isDark ? '#d4d4d4' : '#1f2328';
		const fontSize = this.zoomService.editorFontSize();
		return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
      font-size: ${fontSize}px;
      margin: 16px;
      line-height: 1.5;
      background: ${bg};
      color: ${color};
    }
  </style>
</head>
<body>
${rawContent}
</body>
</html>`;
	});

	// Image viewer state
	readonly Math = Math;
	public imageZoom = signal<number>(1.0);
	public imageDimensions = signal<{ width: number; height: number } | null>(null);

	readonly activeFileIsImage = computed(() => {
		const f = this.workspaceService.activeFile();
		if (!f) return null;
		if (f.isImage || isImageFile(f.name)) return f;
		return null;
	});

	readonly activeFileIsBinary = computed(() => {
		const f = this.workspaceService.activeFile();
		if (!f) return null;
		if (f.isBinary || f.language === 'binary' || isBinaryFile(f.name)) return f;
		return null;
	});

	private editorInstance: monaco.editor.IStandaloneCodeEditor | null = null;
	private diffEditorInstance: monaco.editor.IStandaloneDiffEditor | null = null;
	private fileModels = new Map<string, monaco.editor.ITextModel>();
	private originalDiffModels = new Map<string, monaco.editor.ITextModel>();
	private fileViewStates = new Map<string, monaco.editor.ICodeEditorViewState>();
	private saveViewStateDebounceTimer: any = null;
	private currentActiveFileId: string | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private static markersListenerRegistered = false;
	private isProgrammaticUpdate = false;
	private aiThinkingWidget: AiThinkingWidget | null = null;
	private highlightDecorations: monaco.editor.IEditorDecorationsCollection | null = null;

	constructor() {
		this.initMonacoEnvironment();

		// Effect to layout AI thinking widget above cursor when generating state changes
		effect(() => {
			const isGenerating = this.aiService.isGenerating();
			if (this.editorInstance && this.aiThinkingWidget) {
				this.editorInstance.layoutContentWidget(this.aiThinkingWidget);
			}
		});

		// Effect to switch active file in Monaco or reset image/binary viewer
		effect(
			() => {
				const active = this.workspaceService.activeFile();
				if (active) {
					untracked(() => {
						this.closePreviewFind();
						this.closeHexFind();
						const isImg = active.isImage || isImageFile(active.name);
						const isBin =
							active.isBinary ||
							active.language === 'binary' ||
							isBinaryFile(active.name);
						if (isImg || isBin) {
							if (this.currentActiveFileId && this.editorInstance) {
								this.saveCurrentFileViewState(this.currentActiveFileId);
								this.currentActiveFileId = null;
							}
							if (this.editorInstance && this.editorInstance.getModel()) {
								this.editorInstance.setModel(null);
							}
							if (isImg) {
								this.imageZoom.set(1.0);
								this.imageDimensions.set(null);
							}
						} else if (this.editorInstance) {
							this.switchToFile(active);
						}
					});
				} else {
					const editor = this.editorInstance;
					if (editor) {
						untracked(() => {
							if (this.currentActiveFileId) {
								this.saveCurrentFileViewState(this.currentActiveFileId);
								this.currentActiveFileId = null;
							}
							if (editor.getModel()) {
								editor.setModel(null);
							}
						});
					}
				}
			},
			{ allowSignalWrites: true },
		);

		// Effect to dispose and release Monaco models for closed tabs to prevent memory leaks
		effect(() => {
			const tabs = this.workspaceService.openTabs();
			const openIds = new Set(tabs.map((t) => t.id));
			const editor = this.editorInstance;

			// Clean up fileModels for tabs that were closed
			for (const [fileId, model] of this.fileModels.entries()) {
				if (!openIds.has(fileId)) {
					if (editor && editor.getModel() === model) {
						editor.setModel(null);
					}
					if (!model.isDisposed()) {
						model.dispose();
					}
					this.fileModels.delete(fileId);
					this.fileViewStates.delete(fileId);
					if (this.currentActiveFileId === fileId) {
						this.currentActiveFileId = null;
					}
				}
			}

			// Clean up originalDiffModels for tabs that were closed
			for (const [fileId, model] of this.originalDiffModels.entries()) {
				if (!openIds.has(fileId)) {
					if (!model.isDisposed()) {
						model.dispose();
					}
					this.originalDiffModels.delete(fileId);
				}
			}
		});

		// Effect to reactively update editor font size when zoom changes
		effect(() => {
			const fontSize = this.zoomService.editorFontSize();
			const lineHeight = Math.round(fontSize * 1.5);
			if (this.editorInstance) {
				this.editorInstance.updateOptions({
					fontSize,
					lineHeight,
				});
			}
			if (this.diffEditorInstance) {
				this.diffEditorInstance.getOriginalEditor().updateOptions({
					fontSize,
					lineHeight,
				});
				this.diffEditorInstance.getModifiedEditor().updateOptions({
					fontSize,
					lineHeight,
				});
			}
		});

		// Effect to switch Monaco theme reactively
		effect(() => {
			const theme = this.themeService.currentTheme();
			const monacoTheme = theme === 'light' ? 'vector-light' : 'vector-dark';
			monaco.editor.setTheme(monacoTheme);
		});

		// Effect to handle diff mode and file changes
		effect(() => {
			const isDiff = this.workspaceService.diffModeActive();
			const diffFile = this.workspaceService.activeDiffFile();
			if (isDiff && diffFile) {
				if (!this.diffEditorInstance) {
					this.createDiffEditor();
				}
				this.setupDiffModels(diffFile);
				setTimeout(() => {
					this.diffEditorInstance?.layout();
				}, 0);
			} else {
				if (this.diffEditorInstance) {
					this.diffEditorInstance.setModel(null);
				}
				setTimeout(() => {
					this.editorInstance?.layout();
				}, 0);
			}
		});

		// Effect to toggle diff renderSideBySide
		effect(() => {
			const sideBySide = this.workspaceService.diffRenderSideBySide();
			if (this.diffEditorInstance) {
				this.diffEditorInstance.updateOptions({
					renderSideBySide: sideBySide,
				});
			}
		});

		// Effect to jump to line (e.g. from Grep search or Go to Definition)
		effect(() => {
			const jump = this.workspaceService.pendingLineJump();
			if (jump && this.editorInstance) {
				const active = this.workspaceService.activeFile();
				if (
					active &&
					(active.isBinary || active.language === 'binary' || isBinaryFile(active.name))
				) {
					this.workspaceService.pendingLineJump.set(null);
					return;
				}
				if (
					!jump.fileId ||
					(active && (active.id === jump.fileId || active.path === jump.fileId))
				) {
					const model = this.editorInstance.getModel();
					if (
						model &&
						model.getLineCount() < jump.lineNumber &&
						active &&
						!active.isLoaded
					) {
						return;
					}
					if (model) {
						this.editorInstance.revealLineInCenter(jump.lineNumber);
						this.editorInstance.setPosition({
							lineNumber: jump.lineNumber,
							column: jump.column || 1,
						});
						this.editorInstance.focus();
					}
					this.workspaceService.pendingLineJump.set(null);
				}
			}
		});

		// Effect to update content programmatically (from AI tools / external changes)
		effect(() => {
			const rep = this.workspaceService.pendingContentReplacement();
			if (rep && this.editorInstance) {
				const model =
					this.fileModels.get(rep.fileId) ||
					(this.currentActiveFileId === rep.fileId
						? this.editorInstance.getModel()
						: null);
				if (model) {
					this.isProgrammaticUpdate = true;
					model.setValue(rep.newContent);
					this.isProgrammaticUpdate = false;
				}
				this.workspaceService.pendingContentReplacement.set(null);
			}
		});

		// Effect to highlight line range and scroll into center (from Ada / CLI goto)
		effect(() => {
			const hl = this.workspaceService.pendingHighlight();
			if (hl && this.editorInstance) {
				const active = this.workspaceService.activeFile();
				if (
					active &&
					(active.isBinary || active.language === 'binary' || isBinaryFile(active.name))
				) {
					this.workspaceService.pendingHighlight.set(null);
					return;
				}
				if (active && (active.id === hl.fileId || active.path === hl.fileId)) {
					this.applyHighlight(hl.highlightStart, hl.highlightEnd);
					this.workspaceService.pendingHighlight.set(null);
				}
			}
		});

		// Effect to trigger goto line prompt on demand
		effect(() => {
			const req = this.workspaceService.pendingGotoLine();
			if (req > 0) {
				untracked(() => {
					this.triggerGotoLine();
				});
			}
		});

		// Effect to toggle Sticky Scroll dynamically
		effect(() => {
			const enabled = this.workspaceService.stickyScrollEnabled();
			if (this.editorInstance) {
				this.editorInstance.updateOptions({
					stickyScroll: {
						enabled,
						maxLineCount: 5,
						defaultModel: 'foldingProviderModel',
					},
				});
			}
		});

		// Effect to update Monaco model language
		effect(() => {
			const change = this.workspaceService.pendingLanguageChange();
			if (change && this.editorInstance) {
				const model = this.fileModels.get(change.fileId);
				if (model) {
					monaco.editor.setModelLanguage(model, change.language);
				}
				this.workspaceService.pendingLanguageChange.set(null);
			}
		});

		// Effect to trigger redetect indentation for active file on demand
		effect(
			() => {
				const fileId = this.workspaceService.pendingRedetectIndentation();
				if (fileId && this.editorInstance) {
					const model = this.fileModels.get(fileId);
					const active = this.workspaceService.activeFile();
					if (model && active && active.id === fileId) {
						const defInsertSpaces =
							this.workspaceService.defaultIndentType() === 'spaces';
						const defTabSize = this.workspaceService.defaultTabSize();
						model.detectIndentation(defInsertSpaces, defTabSize);
						this.syncIndentationFromModel(model, active);
					}
					this.workspaceService.pendingRedetectIndentation.set(null);
				}
			},
			{ allowSignalWrites: true },
		);

		// Effect to convert indentation in active file buffer
		effect(
			() => {
				const req = this.workspaceService.pendingConvertIndentation();
				if (req && this.editorInstance) {
					const model =
						(req.fileId ? this.fileModels.get(req.fileId) : null) ||
						this.editorInstance.getModel();
					if (model) {
						this.convertModelIndentation(
							model,
							req.type,
							req.size,
							req.fromType,
							req.fromSize,
						);
					}
					this.workspaceService.pendingConvertIndentation.set(null);
				}
			},
			{ allowSignalWrites: true },
		);

		// Effect to update indentation options
		effect(() => {
			const isTabs = this.workspaceService.indentType() === 'tabs';
			const size = this.workspaceService.tabSize();
			if (this.editorInstance) {
				this.editorInstance.updateOptions({
					insertSpaces: !isTabs,
					tabSize: size,
				});
				const model = this.editorInstance.getModel();
				if (model) {
					const currentOpts = model.getOptions();
					if (currentOpts.insertSpaces !== !isTabs || currentOpts.tabSize !== size) {
						model.updateOptions({
							insertSpaces: !isTabs,
							tabSize: size,
						});
					}
				}
			}
			if (this.diffEditorInstance) {
				this.diffEditorInstance.getOriginalEditor().updateOptions({
					insertSpaces: !isTabs,
					tabSize: size,
				});
				this.diffEditorInstance.getModifiedEditor().updateOptions({
					insertSpaces: !isTabs,
					tabSize: size,
				});
			}
		});

		// Effect to re-layout Monaco editor when preview mode or split changes
		effect(() => {
			this.workspaceService.previewMode();
			this.previewSplitPercent();
			if (this.editorInstance) {
				setTimeout(() => {
					this.editorInstance?.layout();
				}, 30);
			}
		});
	}

	ngOnInit(): void {
		this.initMonacoEnvironment();
		registerOmniFlux(monaco);
		registerPhpLanguageEnhancements(monaco);
		registerAllLanguageSnippets(monaco);
		this.inlineCompletionService.registerProviders(monaco);
		this.symbolNavigationService.registerProviders(monaco);
		this.codeFormattingService.registerProviders(monaco);
		this.registerAiCodeActions();
		this.setupThemes();
		this.createEditor();
		this.createDiffEditor();
		this.workspaceService.registerBeforeCloseCallback(() => {
			this.saveCurrentFileViewState();
		});
		this.workspaceService.onContentProcessedOnSave = (fileId: string, newContent: string) => {
			const model = this.fileModels.get(fileId);
			if (model && model.getValue() !== newContent) {
				this.isProgrammaticUpdate = true;
				try {
					const viewState = this.editorInstance?.saveViewState();
					model.setValue(newContent);
					if (viewState && this.currentActiveFileId === fileId) {
						this.editorInstance?.restoreViewState(viewState);
					}
				} finally {
					this.isProgrammaticUpdate = false;
				}
			}
		};
	}

	@HostListener('window:beforeunload')
	onBeforeUnload(): void {
		this.saveCurrentFileViewState();
	}

	ngAfterViewInit(): void {
		requestAnimationFrame(() => {
			this.editorInstance?.layout();
			this.diffEditorInstance?.layout();
			const active = this.workspaceService.activeFile();
			if (active && !active.isImage) {
				this.restoreFileViewState(active);
			}
		});
	}

	ngOnDestroy(): void {
		if (this.saveViewStateDebounceTimer) {
			clearTimeout(this.saveViewStateDebounceTimer);
		}
		this.saveCurrentFileViewState();
		if (this.resizeObserver) {
			this.resizeObserver.disconnect();
		}
		for (const model of this.fileModels.values()) {
			model.dispose();
		}
		this.fileModels.clear();

		for (const model of this.originalDiffModels.values()) {
			model.dispose();
		}
		this.originalDiffModels.clear();

		if (this.aiThinkingWidget && this.editorInstance) {
			this.editorInstance.removeContentWidget(this.aiThinkingWidget);
			this.aiThinkingWidget = null;
		}

		this.highlightDecorations?.clear();
		this.highlightDecorations = null;

		this.fileViewStates.clear();
		this.currentActiveFileId = null;

		this.markdownImageCache.clear();
		this.pendingMarkdownImages.clear();

		this.editorInstance?.dispose();
		this.diffEditorInstance?.dispose();
		document.body.classList.remove('vide-hide-goto-def');
	}

	private initMonacoEnvironment(): void {
		if (typeof window !== 'undefined' && !(window as any).MonacoEnvironment) {
			(window as any).MonacoEnvironment = {
				getWorker: (_: any, label: string) => {
					const isDevServer =
						typeof window !== 'undefined' &&
						window.location.protocol === 'http:' &&
						(window.location.hostname === 'localhost' ||
							window.location.hostname === '127.0.0.1');

					if (isDevServer) {
						try {
							if (label === 'json') {
								return new Worker(
									new URL('../../workers/json.worker', import.meta.url),
									{
										type: 'module',
									},
								);
							}
							if (label === 'css' || label === 'scss' || label === 'less') {
								return new Worker(
									new URL('../../workers/css.worker', import.meta.url),
									{
										type: 'module',
									},
								);
							}
							if (label === 'html' || label === 'handlebars' || label === 'razor') {
								return new Worker(
									new URL('../../workers/html.worker', import.meta.url),
									{
										type: 'module',
									},
								);
							}
							if (label === 'typescript' || label === 'javascript') {
								return new Worker(
									new URL('../../workers/ts.worker', import.meta.url),
									{
										type: 'module',
									},
								);
							}
							return new Worker(
								new URL('../../workers/editor.worker', import.meta.url),
								{
									type: 'module',
								},
							);
						} catch {
							// Fallback to main thread
						}
					}

					// In packaged desktop mode on Linux (WebKitGTK under custom scheme or tauri.localhost),
					// ES module workers fail to handshake and cause Monaco to hang indefinitely.
					// Throwing here cleanly triggers Monaco's built-in synchronous main-thread worker.
					throw new Error('Web Workers disabled for WebKitGTK desktop packaged mode');
				},
			};
		}

		// Configure TypeScript & JavaScript defaults for IntelliSense & diagnostics
		const tsLang = (monaco.languages as any).typescript;
		if (tsLang) {
			// Ignore errors related to missing external module definitions, dynamic imports in non-ESM, and import.meta
			const ignoredCodes = [1323, 1343, 1470, 2307, 2688, 2792, 7016];

			tsLang.typescriptDefaults?.setDiagnosticsOptions({
				noSemanticValidation: false,
				noSyntaxValidation: false,
				diagnosticCodesToIgnore: ignoredCodes,
			});
			tsLang.javascriptDefaults?.setDiagnosticsOptions({
				noSemanticValidation: false,
				noSyntaxValidation: false,
				diagnosticCodesToIgnore: ignoredCodes,
			});
			tsLang.typescriptDefaults?.setCompilerOptions({
				target: 99, // ESNext
				allowNonTextExtensions: true,
				moduleResolution: 2, // NodeJs
				module: 99, // ESNext
				noEmit: true,
				esModuleInterop: true,
				allowJs: true,
			});
			tsLang.javascriptDefaults?.setCompilerOptions({
				target: 99, // ESNext
				allowNonTextExtensions: true,
				moduleResolution: 2, // NodeJs
				module: 99, // ESNext
				noEmit: true,
				esModuleInterop: true,
				allowJs: true,
			});
		}

		// Global marker listener to strip ignored diagnostic codes and clear diff markers
		if (
			!EditorComponent.markersListenerRegistered &&
			typeof monaco !== 'undefined' &&
			monaco.editor
		) {
			EditorComponent.markersListenerRegistered = true;
			let isCleaningMarkers = false;
			monaco.editor.onDidChangeMarkers((uris) => {
				if (isCleaningMarkers) return;
				for (const uri of uris) {
					const uriStr = uri.toString();
					if (uriStr.includes('diff-original')) {
						const model = monaco.editor.getModel(uri);
						if (model && !model.isDisposed()) {
							try {
								isCleaningMarkers = true;
								monaco.editor.setModelMarkers(model, 'typescript', []);
								monaco.editor.setModelMarkers(model, 'javascript', []);
							} finally {
								isCleaningMarkers = false;
							}
						}
						continue;
					}

					const markers = monaco.editor.getModelMarkers({ resource: uri });
					const hasBad = markers.some((m) =>
						[1323, 1343, 1470, 2307, 2688, 2792, 7016].includes(Number(m.code)),
					);
					if (hasBad) {
						const cleanMarkers = markers.filter(
							(m) => ![1323, 1343, 1470, 2307, 2688, 2792, 7016].includes(Number(m.code)),
						);
						const model = monaco.editor.getModel(uri);
						if (model && !model.isDisposed()) {
							try {
								isCleaningMarkers = true;
								monaco.editor.setModelMarkers(model, 'typescript', cleanMarkers);
							} finally {
								isCleaningMarkers = false;
							}
						}
					}
				}
			});
		}
	}

	private setupThemes(): void {
		// Light theme (Default)
		monaco.editor.defineTheme('vector-light', {
			base: 'vs',
			inherit: true,
			rules: [
				{ token: 'keyword.routing', foreground: '006699', fontStyle: 'bold' },
				{ token: 'keyword.other.http', foreground: '795E26', fontStyle: 'bold' },
				{ token: 'variable.name', foreground: '001080' },
				{ token: 'support.function', foreground: '795E26' },
				{ token: 'keyword', foreground: 'AF00DB' },
				{ token: 'storage.type', foreground: '0000FF' },
				{ token: 'string', foreground: 'A31515' },
				{ token: 'number', foreground: '098658' },
				{ token: 'comment', foreground: '008000', fontStyle: 'italic' },
			],
			colors: {
				'editor.background': '#ffffff',
				'editor.foreground': '#1e1e1e',
				'editorCursor.foreground': '#000000',
				'editor.lineHighlightBackground': '#f5f5f5',
				'editorLineNumber.foreground': '#237893',
				'editorLineNumber.activeForeground': '#0b216f',
				'editor.selectionBackground': '#add6ff',
				'editor.inactiveSelectionBackground': '#e5ebf1',
				// VS Code style diff colors
				'diffEditor.insertedTextBackground': 'rgba(46, 160, 67, 0.35)',
				'diffEditor.insertedLineBackground': 'rgba(46, 160, 67, 0.20)',
				'diffEditor.removedTextBackground': 'rgba(248, 81, 73, 0.28)',
				'diffEditor.removedLineBackground': 'rgba(248, 81, 73, 0.14)',
				'diffEditorGutter.insertedLineGutterBackground': 'rgba(46, 160, 67, 0.50)',
				'diffEditorGutter.removedLineGutterBackground': 'rgba(248, 81, 73, 0.45)',
				'diffEditor.diagonalFill': '#efefef',
			},
		});

		// Dark theme
		monaco.editor.defineTheme('vector-dark', {
			base: 'vs-dark',
			inherit: true,
			rules: [
				{ token: 'keyword.routing', foreground: '4EC9B0', fontStyle: 'bold' },
				{ token: 'keyword.other.http', foreground: 'DCDCAA', fontStyle: 'bold' },
				{ token: 'variable.name', foreground: '9CDCFE' },
				{ token: 'support.function', foreground: 'DCDCAA' },
				{ token: 'keyword', foreground: 'C586C0' },
				{ token: 'storage.type', foreground: '569CD6' },
				{ token: 'string', foreground: 'CE9178' },
				{ token: 'number', foreground: 'B5CEA8' },
				{ token: 'comment', foreground: '6A9955', fontStyle: 'italic' },
			],
			colors: {
				'editor.background': '#1e1e1e',
				'editor.foreground': '#d4d4d4',
				'editorCursor.foreground': '#aeafad',
				'editor.lineHighlightBackground': '#2a2d2e',
				'editorLineNumber.foreground': '#858585',
				'editorLineNumber.activeForeground': '#c6c6c6',
				'editor.selectionBackground': '#264f78',
				'editor.inactiveSelectionBackground': '#3a3d41',
				// VS Code style diff colors
				'diffEditor.insertedTextBackground': 'rgba(46, 160, 67, 0.35)',
				'diffEditor.insertedLineBackground': 'rgba(46, 160, 67, 0.20)',
				'diffEditor.removedTextBackground': 'rgba(248, 81, 73, 0.30)',
				'diffEditor.removedLineBackground': 'rgba(248, 81, 73, 0.15)',
				'diffEditorGutter.insertedLineGutterBackground': 'rgba(46, 160, 67, 0.50)',
				'diffEditorGutter.removedLineGutterBackground': 'rgba(248, 81, 73, 0.45)',
				'diffEditor.diagonalFill': '#2a2d2e',
			},
		});
	}

	private createEditor(): void {
		const active = this.workspaceService.activeFile();
		const initialModel = active ? this.getOrCreateModel(active) : null;
		this.currentActiveFileId = active ? active.id : null;

		const initialMonacoTheme =
			this.themeService.currentTheme() === 'light' ? 'vector-light' : 'vector-dark';

		this.editorInstance = monaco.editor.create(this.editorContainer.nativeElement, {
			model: initialModel,
			theme: initialMonacoTheme,
			fontSize: this.zoomService.editorFontSize(),
			fontWeight: '500',
			lineHeight: Math.round(this.zoomService.editorFontSize() * 1.5),
			mouseWheelZoom: true,
			wordWrap: 'on',
			tabSize: 4,
			insertSpaces: false,
			detectIndentation: true,
			fontFamily:
				"'Consolas', 'Ubuntu Mono', 'DejaVu Sans Mono', 'Noto Sans Hebrew', 'Courier New', monospace",
			fontLigatures: true,
			lineNumbers: 'on',
			roundedSelection: false,
			scrollBeyondLastLine: false,
			readOnly: false,
			cursorBlinking: 'smooth',
			smoothScrolling: true,
			contextmenu: true,
			minimap: { enabled: true },
			automaticLayout: false,
			inlineSuggest: {
				enabled: true,
				mode: 'subwordSmart',
				showToolbar: 'always',
			},
			suggest: {
				preview: true,
				showIcons: true,
				snippetsPreventQuickSuggestions: false,
			},
			quickSuggestions: {
				other: true,
				comments: true,
				strings: true,
			},
			suggestOnTriggerCharacters: true,
			tabCompletion: 'on',
			acceptSuggestionOnEnter: 'smart',
			wordBasedSuggestions: 'allDocuments',
			snippetSuggestions: 'top',
			stickyScroll: {
				enabled: true,
				maxLineCount: 5,
				defaultModel: 'foldingProviderModel',
			},
		});

		// Floating AI Thinking widget above cursor
		this.aiThinkingWidget = new AiThinkingWidget(this.editorInstance, () =>
			this.aiService.isGenerating(),
		);
		this.editorInstance.addContentWidget(this.aiThinkingWidget);

		// Listen to cursor position changes
		this.editorInstance.onDidChangeCursorPosition((e) => {
			if (this.isProgrammaticUpdate) return;
			this.cursorChange.emit({
				line: e.position.lineNumber,
				column: e.position.column,
			});
			const active = this.workspaceService.activeFile();
			if (active) {
				active.cursor = { line: e.position.lineNumber, column: e.position.column };
				this.workspaceService.updateFileCursor(active.id, {
					line: e.position.lineNumber,
					column: e.position.column,
				});
				this.navigationHistoryService.recordCursorMovement(
					active,
					e.position.lineNumber,
					e.position.column,
				);
			}
			if (this.aiThinkingWidget && this.aiService.isGenerating()) {
				this.editorInstance?.layoutContentWidget(this.aiThinkingWidget);
			}
			this.updateDefinitionContext(e.position);
			this.queueSaveCurrentViewState();
		});

		// Listen to scroll changes to persist scroll position
		this.editorInstance.onDidScrollChange(() => {
			if (this.isProgrammaticUpdate) return;
			this.queueSaveCurrentViewState();
		});

		// Listen to content changes
		this.editorInstance.onDidChangeModelContent(() => {
			if (this.isProgrammaticUpdate) return;
			this.clearHighlight();
			const activeFile = this.workspaceService.activeFile();
			if (activeFile && this.editorInstance) {
				if (activeFile.isPreview) {
					this.workspaceService.pinTab(activeFile.id);
				}
				const val = this.editorInstance.getValue();
				this.workspaceService.updateContent(activeFile.id, val);
				const pos = this.editorInstance.getPosition();
				if (pos) {
					this.navigationHistoryService.recordEditLocation(
						activeFile,
						pos.lineNumber,
						pos.column,
					);
				}
				const model = this.editorInstance.getModel();
				if (
					model &&
					(!activeFile.language || activeFile.language === 'plaintext') &&
					val.length < 50000
				) {
					const detected = detectLanguage(activeFile.name, val);
					if (detected !== 'plaintext' && detected !== activeFile.language) {
						activeFile.language = detected;
						monaco.editor.setModelLanguage(model, detected);
						this.workspaceService.updateFileLanguage(activeFile.id, detected);
					}
				}
			}
		});

		// Keyboard shortcut: Escape to dismiss/clear highlight decorations
		this.editorInstance.addCommand(monaco.KeyCode.Escape, () => {
			this.clearHighlight();
		});

		// Keyboard shortcut: Ctrl+S (Cmd+S) to save active file
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
			this.workspaceService.saveCurrentFile();
		});

		// Keyboard shortcut: Ctrl+P / Cmd+P to open file search
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => {
			this.workspaceService.openModal('file-search');
		});

		// Keyboard shortcut: Ctrl+Shift+P / Cmd+Shift+P to open file search / command palette
		this.editorInstance.addCommand(
			monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP,
			() => {
				this.workspaceService.openModal('file-search');
			},
		);

		// Keyboard shortcut: Ctrl+B to toggle sidebar
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB, () => {
			this.workspaceService.toggleSidebar();
		});

		// Keyboard shortcut: Ctrl+Shift+F to open global search
		this.editorInstance.addCommand(
			monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF,
			() => {
				this.workspaceService.setSidebarView('search');
			},
		);

		// Keyboard shortcut: Ctrl+O to open folder
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyO, () => {
			this.workspaceService.openDirectoryFromDisk();
		});

		// Keyboard shortcut: Ctrl+N to create new file
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN, () => {
			this.workspaceService.openModal('new-file');
		});

		// Keyboard shortcuts for Zoom In / Out / Reset
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Equal, () => {
			this.zoomService.zoomIn();
		});
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Minus, () => {
			this.zoomService.zoomOut();
		});
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Digit0, () => {
			this.zoomService.resetZoom();
		});
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.NumpadAdd, () => {
			this.zoomService.zoomIn();
		});
		this.editorInstance.addCommand(
			monaco.KeyMod.CtrlCmd | monaco.KeyCode.NumpadSubtract,
			() => {
				this.zoomService.zoomOut();
			},
		);
		this.editorInstance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Numpad0, () => {
			this.zoomService.resetZoom();
		});

		// Keyboard shortcut: Ctrl+Shift+V to toggle preview if active file is previewable
		this.editorInstance.addCommand(
			monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyV,
			() => {
				if (this.isCurrentPreviewable()) {
					this.workspaceService.togglePreview();
				}
			},
		);

		// Keyboard shortcut: Shift+Alt+F / Ctrl+Shift+I to Format Document
		this.editorInstance.addCommand(
			monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF,
			() => {
				this.editorInstance?.getAction('editor.action.formatDocument')?.run();
			},
		);
		this.editorInstance.addCommand(
			monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyI,
			() => {
				this.editorInstance?.getAction('editor.action.formatDocument')?.run();
			},
		);

		// Keyboard shortcut / Command: Ctrl+Alt+P (Cmd+Alt+P) to propagate edit pattern to following lines
		this.editorInstance.addAction({
			id: 'vide.ai.propagatePattern',
			label: '✨ AI: Propagate Edit Pattern to Following Lines',
			keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyP],
			contextMenuGroupId: 'modification',
			contextMenuOrder: 1.5,
			run: async (ed) => {
				await this.propagateEditPattern(ed);
			},
		});

		// Action & Shortcut: Shift+F12 to Find References (at top of context menu)
		this.editorInstance.addAction({
			id: 'vide.findReferences',
			label: 'Find References',
			keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
			contextMenuGroupId: 'navigation',
			contextMenuOrder: 0.1,
			run: async (ed) => {
				const pos = ed.getPosition();
				const model = ed.getModel();
				if (pos && model) {
					await this.symbolNavigationService.triggerFindReferences(model, pos);
				}
			},
		});

		// Action & Shortcut: Ctrl+Left / Alt+Left for Navigation History: Go Back (Pop from stack)
		this.editorInstance.addAction({
			id: 'vide.navigateBack',
			label: 'Pop from Stack / Go Back (Ctrl+←)',
			keybindings: [
				monaco.KeyMod.CtrlCmd | monaco.KeyCode.LeftArrow,
				monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow,
			],
			contextMenuGroupId: 'navigation',
			contextMenuOrder: 0.2,
			run: async () => {
				await this.navigationHistoryService.navigateBack();
			},
		});

		// Action & Shortcut: Ctrl+Right / Alt+Right for Navigation History: Go Forward
		this.editorInstance.addAction({
			id: 'vide.navigateForward',
			label: 'Go Forward (Ctrl+→)',
			keybindings: [
				monaco.KeyMod.CtrlCmd | monaco.KeyCode.RightArrow,
				monaco.KeyMod.Alt | monaco.KeyCode.RightArrow,
			],
			contextMenuGroupId: 'navigation',
			contextMenuOrder: 0.3,
			run: async () => {
				await this.navigationHistoryService.navigateForward();
			},
		});

		// Action: Show Navigation Stack (Recent 30 Locations)
		this.editorInstance.addAction({
			id: 'vide.showNavigationStack',
			label: 'Navigation Stack (Recent 30 Locations)',
			contextMenuGroupId: 'navigation',
			contextMenuOrder: 0.4,
			run: () => {
				this.navigationHistoryService.openDropdown();
			},
		});

		// Action & Shortcut: Alt+A to manually bookmark/save position in navigation stack
		this.editorInstance.addAction({
			id: 'vide.addToStack',
			label: 'Add to Stack',
			keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.KeyA],
			contextMenuGroupId: 'navigation',
			contextMenuOrder: 1.25,
			run: (ed) => {
				const pos = ed.getPosition();
				const active = this.workspaceService.activeFile();
				if (pos && active) {
					this.navigationHistoryService.addManualLocation(
						active,
						pos.lineNumber,
						pos.column,
					);
				}
			},
		});

		// Reconfigure Monaco MenuRegistry: Move "Go to Symbol..." (editor.action.quickOutline)
		// from 'navigation' group (where order was 3) into '1_modification' with order 1.05
		// so it appears immediately above "Rename Symbol" (which has group '1_modification' and order 1.1)
		try {
			const menuItems = (MenuRegistry as any).getMenuItems(MenuId.EditorContext);
			if (Array.isArray(menuItems)) {
				for (const item of menuItems) {
					if (item?.command?.id === 'editor.action.quickOutline') {
						item.group = '1_modification';
						item.order = 1.05;
					}
				}
			}
		} catch (e) {
			console.warn('Could not reorder Go to Symbol action in MenuRegistry', e);
		}

		// Hide "Go to Definition" when on definition, and always unify references
		this.editorInstance.onContextMenu((e) => {
			const pos = e.target?.position || this.editorInstance?.getPosition();
			this.updateDefinitionContext(pos);
			this.purgeDefinitionMenuItems();
		});

		this.setupKeyboardLayoutFix(this.editorInstance);

		// Precision resize handling for both standard and diff editor
		this.resizeObserver = new ResizeObserver(() => {
			this.editorInstance?.layout();
			this.diffEditorInstance?.layout();
		});
		this.resizeObserver.observe(this.editorContainer.nativeElement);
		this.resizeObserver.observe(this.diffContainer.nativeElement);

		const isBin =
			active &&
			(active.isBinary || active.language === 'binary' || isBinaryFile(active.name));
		if (active && !active.isImage && !isBin) {
			this.switchToFile(active);
		}
	}

	private updateDefinitionContext(targetPos?: monaco.IPosition | null): void {
		if (!this.editorInstance) return;
		const model = this.editorInstance.getModel();
		const pos = targetPos || this.editorInstance.getPosition();
		if (!model || !pos) return;

		const atDef = this.symbolNavigationService.isCursorOnDefinition(model, pos);

		// 1. Update Monaco internal context key so Monaco natively omits Go to Definition, Peek Definition, and redundant Go to References
		try {
			const contextKeyService = (this.editorInstance as any)._contextKeyService;
			if (contextKeyService?.setContext) {
				contextKeyService.setContext('editorHasDefinitionProvider', !atDef);
				contextKeyService.setContext('editorHasReferenceProvider', false);
			}
		} catch {
			// Fallback if Monaco internals change
		}

		// 2. Toggle body class for instant CSS rule
		document.body.classList.toggle('vide-hide-goto-def', atDef);

		// 3. Proactively cleanse context menu DOM
		this.purgeDefinitionMenuItems();
	}

	private purgeDefinitionMenuItems(): void {
		const isAtDef = document.body.classList.contains('vide-hide-goto-def');
		const purge = () => {
			document
				.querySelectorAll('.monaco-menu .action-item, .context-view .action-item')
				.forEach((item) => {
					const text = (item.textContent || '').trim();
					const aria =
						item.querySelector('[aria-label]')?.getAttribute('aria-label') || '';
					const title = item.getAttribute('title') || '';

					// Purge redundant built-in reference actions (unified to our Find References)
					const isRedundantRef =
						(text.toLowerCase().includes('reference') ||
							aria.toLowerCase().includes('reference') ||
							title.toLowerCase().includes('reference')) &&
						!text.includes('Find References') &&
						!aria.includes('Find References') &&
						!text.includes('Navigation Stack') &&
						!aria.includes('Navigation Stack');

					if (isRedundantRef) {
						(item as HTMLElement).style.display = 'none';
					}

					// Purge definition actions when cursor is already on definition line
					if (isAtDef) {
						if (
							text.includes('Go to Definition') ||
							text.includes('Peek Definition') ||
							aria.includes('Go to Definition') ||
							aria.includes('Peek Definition')
						) {
							(item as HTMLElement).style.display = 'none';
						}
					}
				});

			// Ensure "Go to Symbol..." is visually positioned directly above "Rename Symbol" in DOM
			const allItems = Array.from(
				document.querySelectorAll<HTMLElement>(
					'.monaco-menu .action-item, .context-view .action-item',
				),
			);
			const gotoSymbolEl = allItems.find((item) => {
				const t = (item.textContent || '').trim().toLowerCase();
				const a = (
					item.querySelector('[aria-label]')?.getAttribute('aria-label') || ''
				).toLowerCase();
				return t.includes('go to symbol') || a.includes('go to symbol');
			});
			const renameSymbolEl = allItems.find((item) => {
				const t = (item.textContent || '').trim().toLowerCase();
				const a = (
					item.querySelector('[aria-label]')?.getAttribute('aria-label') || ''
				).toLowerCase();
				return t.includes('rename symbol') || a.includes('rename symbol');
			});

			if (
				gotoSymbolEl &&
				renameSymbolEl &&
				gotoSymbolEl.parentElement &&
				gotoSymbolEl.parentElement === renameSymbolEl.parentElement
			) {
				if (gotoSymbolEl.nextElementSibling !== renameSymbolEl) {
					renameSymbolEl.parentElement.insertBefore(gotoSymbolEl, renameSymbolEl);
				}
			}

			// Ensure "Add to Stack" is visually positioned directly after "Peek Definition" / "Peek"
			const addToStackEl = allItems.find((item) => {
				const t = (item.textContent || '').trim().toLowerCase();
				const a = (
					item.querySelector('[aria-label]')?.getAttribute('aria-label') || ''
				).toLowerCase();
				return t.includes('add to stack') || a.includes('add to stack');
			});
			const peekEl = allItems.find((item) => {
				if (item.style.display === 'none') return false;
				const t = (item.textContent || '').trim().toLowerCase();
				const a = (
					item.querySelector('[aria-label]')?.getAttribute('aria-label') || ''
				).toLowerCase();
				return t.startsWith('peek') || a.startsWith('peek');
			});

			if (
				addToStackEl &&
				peekEl &&
				addToStackEl.parentElement &&
				addToStackEl.parentElement === peekEl.parentElement
			) {
				if (peekEl.nextElementSibling !== addToStackEl) {
					peekEl.parentElement.insertBefore(addToStackEl, peekEl.nextSibling);
				}
			}

			// Clean up any redundant consecutive separators in the menu
			const containers = Array.from(
				document.querySelectorAll<HTMLElement>(
					'.monaco-menu .actions-container, .context-view .actions-container',
				),
			);
			for (const container of containers) {
				const children = Array.from(container.children) as HTMLElement[];
				let prevWasSeparator = false;
				for (const child of children) {
					if (child.style.display === 'none') continue;
					const isSep =
						child.classList.contains('separator') ||
						child.getAttribute('role') === 'presentation';
					if (isSep && prevWasSeparator) {
						child.style.display = 'none';
					} else if (isSep) {
						prevWasSeparator = true;
					} else {
						prevWasSeparator = false;
					}
				}
			}
		};

		purge();
		requestAnimationFrame(purge);
		setTimeout(purge, 20);
		setTimeout(purge, 60);
		setTimeout(purge, 150);
	}

	private getViewStateStorageKey(): string {
		let ws =
			this.workspaceService.nativeWorkspacePath() ||
			(typeof localStorage !== 'undefined'
				? localStorage.getItem('vector_last_native_path')
				: null) ||
			(typeof localStorage !== 'undefined'
				? localStorage.getItem('vector_last_workspace_name')
				: null) ||
			'default';
		ws = ws.replace(/\/+$/, '');
		return `vide_file_view_states_${ws}`;
	}

	private getSavedViewState(file: WorkspaceFile): monaco.editor.ICodeEditorViewState | null {
		const memVs =
			this.fileViewStates.get(file.id) ||
			(file.path ? this.fileViewStates.get(file.path) : null);
		if (memVs) return memVs;

		if (typeof localStorage === 'undefined') return null;
		try {
			const storageKey = this.getViewStateStorageKey();
			const raw = localStorage.getItem(storageKey);
			if (raw) {
				const allStates = JSON.parse(raw);
				const stored = (file.path && allStates[file.path]) || allStates[file.id];
				if (stored) {
					const vs = stored.viewState || stored;
					this.fileViewStates.set(file.id, vs);
					if (file.path) this.fileViewStates.set(file.path, vs);
					return vs;
				}
			}
		} catch (e) {
			console.warn('Failed to load view state from localStorage:', e);
		}
		return null;
	}

	private restoreFileViewState(file: WorkspaceFile): void {
		if (!this.editorInstance) return;
		const vs = this.getSavedViewState(file);
		if (vs) {
			this.editorInstance.restoreViewState(vs);
			const vsPos = vs.cursorState?.[0]?.position;
			const targetPos =
				file.cursor &&
				(file.cursor.line > 1 || file.cursor.column > 1) &&
				(!vsPos || vsPos.lineNumber <= 1)
					? { lineNumber: file.cursor.line, column: file.cursor.column || 1 }
					: vsPos ||
						(file.cursor
							? { lineNumber: file.cursor.line, column: file.cursor.column || 1 }
							: null);

			if (targetPos) {
				if (targetPos.lineNumber > 1 || targetPos.column > 1) {
					this.editorInstance.setPosition(targetPos);
					requestAnimationFrame(() => {
						if (this.currentActiveFileId === file.id && this.editorInstance) {
							this.editorInstance.revealPositionInCenterIfOutsideViewport(targetPos);
						}
					});
				}
			}
		} else if (file.cursor && (file.cursor.line > 1 || file.cursor.column > 1)) {
			const pos = { lineNumber: file.cursor.line, column: file.cursor.column || 1 };
			this.editorInstance.setPosition(pos);
			requestAnimationFrame(() => {
				if (this.currentActiveFileId === file.id && this.editorInstance && file.cursor) {
					this.editorInstance.revealPositionInCenterIfOutsideViewport(pos);
				}
			});
		}
	}

	private saveCurrentFileViewState(targetFileId?: string): void {
		if (!this.editorInstance) return;
		if (this.workspaceService.isRestoringSession()) return;
		const fileId = targetFileId || this.currentActiveFileId;
		if (!fileId) return;

		const file = this.workspaceService
			.files()
			.find((f) => f.id === fileId || f.path === fileId);
		if (
			!file ||
			file.isImage ||
			file.isBinary ||
			file.language === 'binary' ||
			isBinaryFile(file.name)
		)
			return;

		const vs = this.editorInstance.saveViewState();
		if (!vs) return;

		this.fileViewStates.set(file.id, vs);
		if (file.path) {
			this.fileViewStates.set(file.path, vs);
		}

		const pos = this.editorInstance.getPosition();
		if (pos) {
			file.cursor = { line: pos.lineNumber, column: pos.column };
			this.workspaceService.updateFileCursor(file.id, {
				line: pos.lineNumber,
				column: pos.column,
			});
		}

		if (typeof localStorage === 'undefined') return;
		try {
			const storageKey = this.getViewStateStorageKey();
			const raw = localStorage.getItem(storageKey);
			const allStates: Record<string, any> = raw ? JSON.parse(raw) : {};

			const fileKey = file.path || file.id;
			allStates[fileKey] = {
				viewState: vs,
				cursor: pos ? { lineNumber: pos.lineNumber, column: pos.column } : undefined,
				updatedAt: Date.now(),
			};
			if (file.id && file.id !== fileKey) {
				allStates[file.id] = allStates[fileKey];
			}

			// Limit stored view states to 150 most recent files
			const keys = Object.keys(allStates);
			if (keys.length > 200) {
				const sorted = keys.sort(
					(a, b) => (allStates[b]?.updatedAt || 0) - (allStates[a]?.updatedAt || 0),
				);
				const pruned: Record<string, any> = {};
				for (let i = 0; i < 150; i++) {
					pruned[sorted[i]] = allStates[sorted[i]];
				}
				localStorage.setItem(storageKey, JSON.stringify(pruned));
			} else {
				localStorage.setItem(storageKey, JSON.stringify(allStates));
			}
		} catch (e) {
			console.warn('Failed to save view state to localStorage:', e);
		}
	}

	private queueSaveCurrentViewState(): void {
		if (this.saveViewStateDebounceTimer) {
			clearTimeout(this.saveViewStateDebounceTimer);
		}
		this.saveViewStateDebounceTimer = setTimeout(() => {
			this.saveCurrentFileViewState();
		}, 250);
	}

	private createDiffEditor(): void {
		if (this.diffEditorInstance) return;

		const initialTheme =
			this.themeService.currentTheme() === 'light' ? 'vector-light' : 'vector-dark';

		this.diffEditorInstance = monaco.editor.createDiffEditor(this.diffContainer.nativeElement, {
			theme: initialTheme,
			fontSize: this.zoomService.editorFontSize(),
			fontWeight: '500',
			lineHeight: Math.round(this.zoomService.editorFontSize() * 1.5),
			mouseWheelZoom: true,
			wordWrap: 'on',
			fontFamily:
				"'Consolas', 'Ubuntu Mono', 'DejaVu Sans Mono', 'Noto Sans Hebrew', 'Courier New', monospace",
			fontLigatures: true,
			lineNumbers: 'on',
			roundedSelection: false,
			scrollBeyondLastLine: false,
			readOnly: false,
			originalEditable: false,
			renderSideBySide: this.workspaceService.diffRenderSideBySide(),
			enableSplitViewResizing: true,
			splitViewDefaultRatio: 0.5,
			cursorBlinking: 'smooth',
			smoothScrolling: true,
			contextmenu: true,
			automaticLayout: true,
			diffWordWrap: 'on',
			renderIndicators: true,
			ignoreTrimWhitespace: false,
			renderValidationDecorations: 'off',
		});

		const isTabs = this.workspaceService.indentType() === 'tabs';
		const size = this.workspaceService.tabSize();
		this.diffEditorInstance.getOriginalEditor().updateOptions({
			insertSpaces: !isTabs,
			tabSize: size,
			renderValidationDecorations: 'off',
		});
		this.diffEditorInstance.getModifiedEditor().updateOptions({
			insertSpaces: !isTabs,
			tabSize: size,
			renderValidationDecorations: 'off',
		});

		// Modified editor content changes sync back to WorkspaceService
		this.diffEditorInstance.getModifiedEditor().onDidChangeModelContent(() => {
			if (this.isProgrammaticUpdate) return;
			const activeDiff = this.workspaceService.activeDiffFile();
			if (activeDiff && this.diffEditorInstance) {
				if (activeDiff.isPreview) {
					this.workspaceService.pinTab(activeDiff.id);
				}
				const val = this.diffEditorInstance.getModifiedEditor().getValue();
				this.workspaceService.updateContent(activeDiff.id, val);
				const pos = this.diffEditorInstance.getModifiedEditor().getPosition();
				if (pos) {
					this.navigationHistoryService.recordEditLocation(
						activeDiff,
						pos.lineNumber,
						pos.column,
					);
				}
			}
		});

		// Cursor position in modified editor
		this.diffEditorInstance.getModifiedEditor().onDidChangeCursorPosition((e) => {
			this.cursorChange.emit({
				line: e.position.lineNumber,
				column: e.position.column,
			});
			this.updateActiveDiffIndex(e.position.lineNumber, false);
			const activeDiff = this.workspaceService.activeDiffFile();
			if (activeDiff) {
				this.navigationHistoryService.recordCursorMovement(
					activeDiff,
					e.position.lineNumber,
					e.position.column,
				);
			}
		});

		// Cursor position in original editor
		this.diffEditorInstance.getOriginalEditor().onDidChangeCursorPosition((e) => {
			this.updateActiveDiffIndex(e.position.lineNumber, true);
		});

		// Track diff changes count and active diff index
		this.diffEditorInstance.onDidUpdateDiff(() => {
			const changes = this.diffEditorInstance?.getLineChanges();
			const count = changes ? changes.length : 0;
			this.diffChunkCount.set(count);
			if (count > 0) {
				if (this.currentDiffIndex() === 0) {
					this.currentDiffIndex.set(1);
				}
				this.updateActiveDiffIndex();
			} else {
				this.currentDiffIndex.set(0);
			}
		});

		// Scroll change to track which diff is in viewport (e.g. after clicking overview ruler)
		this.diffEditorInstance.getModifiedEditor().onDidScrollChange(() => {
			this.updateActiveDiffIndexFromScroll();
		});

		// Click inside diff editor container (including overview ruler)
		this.diffContainer.nativeElement.addEventListener('mousedown', () => {
			setTimeout(() => {
				this.updateActiveDiffIndex();
			}, 60);
		});

		// Ctrl+S shortcut to save file while in diff view
		this.diffEditorInstance
			.getModifiedEditor()
			.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
				this.workspaceService.saveCurrentFile();
			});

		// Zoom shortcuts for diff editor
		this.diffEditorInstance
			.getModifiedEditor()
			.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Equal, () => {
				this.zoomService.zoomIn();
			});
		this.diffEditorInstance
			.getModifiedEditor()
			.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Minus, () => {
				this.zoomService.zoomOut();
			});
		// Diff navigation & editor shortcuts in diff view
		[
			this.diffEditorInstance.getModifiedEditor(),
			this.diffEditorInstance.getOriginalEditor(),
		].forEach((ed) => {
			// Diff navigation: F7 / Shift+F7 (JetBrains standard)
			ed.addCommand(monaco.KeyCode.F7, () => {
				this.nextDiff();
			});
			ed.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F7, () => {
				this.prevDiff();
			});
			// Diff navigation: Alt+F5 / Shift+Alt+F5 (VS Code standard)
			ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.F5, () => {
				this.nextDiff();
			});
			ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.F5, () => {
				this.prevDiff();
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => {
				this.workspaceService.openModal('file-search');
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyP, () => {
				this.workspaceService.openModal('file-search');
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB, () => {
				this.workspaceService.toggleSidebar();
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF, () => {
				this.workspaceService.setSidebarView('search');
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.LeftArrow, () => {
				this.navigationHistoryService.navigateBack();
			});
			ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.RightArrow, () => {
				this.navigationHistoryService.navigateForward();
			});
			ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => {
				this.navigationHistoryService.navigateBack();
			});
			ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => {
				this.navigationHistoryService.navigateForward();
			});
			ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () => {
				const pos = ed.getPosition();
				const active =
					this.workspaceService.activeDiffFile() || this.workspaceService.activeFile();
				if (pos && active) {
					this.navigationHistoryService.addManualLocation(
						active,
						pos.lineNumber,
						pos.column,
					);
				}
			});
			ed.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
				ed.getAction('editor.action.formatDocument')?.run();
			});
			this.setupKeyboardLayoutFix(ed);
		});
	}

	/**
	 * Intercepts physical key codes (KeyboardEvent.code) so shortcuts like Ctrl+F, Ctrl+H, Ctrl+/,
	 * Ctrl+Z, Ctrl+Y, Shift+Alt+F, etc. work seamlessly regardless of active OS keyboard layout (e.g. Hebrew).
	 */
	private setupKeyboardLayoutFix(editor: monaco.editor.IStandaloneCodeEditor): void {
		editor.onKeyDown((e: monaco.IKeyboardEvent) => {
			const browserEvent = e.browserEvent;
			if (!browserEvent) return;

			const isCtrlOrCmd = browserEvent.ctrlKey || browserEvent.metaKey;
			const isShift = browserEvent.shiftKey;
			const isAlt = browserEvent.altKey;
			const code = browserEvent.code;
			const key = browserEvent.key ? browserEvent.key.toLowerCase() : '';

			// If the active layout is English (key matches physical code), let Monaco handle everything natively!
			const isEnglishKey =
				(code === 'KeyA' && key === 'a') ||
				(code === 'KeyZ' && key === 'z') ||
				(code === 'KeyY' && key === 'y') ||
				(code === 'KeyD' && key === 'd') ||
				(code === 'KeyG' && key === 'g') ||
				(code === 'KeyH' && key === 'h') ||
				(code === 'KeyF' && key === 'f') ||
				(code === 'Slash' && key === '/') ||
				(code === 'KeyK' && key === 'k') ||
				(code === 'KeyL' && key === 'l') ||
				(code === 'BracketLeft' && key === '[') ||
				(code === 'BracketRight' && key === ']');

			if (isEnglishKey) {
				return;
			}

			// We are in a non-English layout (e.g. Hebrew)
			if (isCtrlOrCmd && !isAlt) {
				// Ctrl+A: Select all
				if (!isShift && code === 'KeyA') {
					e.preventDefault();
					e.stopPropagation();
					const model = editor.getModel();
					if (model) {
						editor.setSelection(model.getFullModelRange());
					}
					return;
				}

				// Ctrl+F: Find
				if (!isShift && code === 'KeyF') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('actions.find')?.run();
					return;
				}

				// Ctrl+H: Replace
				if (!isShift && code === 'KeyH') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.startFindReplaceAction')?.run();
					return;
				}

				// Ctrl+G: Go to line
				if (!isShift && code === 'KeyG') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.gotoLine')?.run();
					return;
				}

				// Ctrl+/: Toggle line comment
				if (!isShift && (code === 'Slash' || code === 'KeyQ')) {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.commentLine')?.run();
					return;
				}

				// Ctrl+Z: Undo
				if (!isShift && code === 'KeyZ') {
					e.preventDefault();
					e.stopPropagation();
					editor.trigger('keyboard', 'undo', null);
					return;
				}

				// Ctrl+Y or Ctrl+Shift+Z: Redo
				if ((!isShift && code === 'KeyY') || (isShift && code === 'KeyZ')) {
					e.preventDefault();
					e.stopPropagation();
					editor.trigger('keyboard', 'redo', null);
					return;
				}

				// Ctrl+D: Add selection to next find match
				if (!isShift && code === 'KeyD') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.addSelectionToNextFindMatch')?.run();
					return;
				}

				// Ctrl+Shift+K: Delete line
				if (isShift && code === 'KeyK') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.deleteLines')?.run();
					return;
				}

				// Ctrl+Shift+L: Select all occurrences
				if (isShift && code === 'KeyL') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.selectHighlights')?.run();
					return;
				}

				// Ctrl+[: Outdent lines
				if (!isShift && code === 'BracketLeft') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.outdentLines')?.run();
					return;
				}

				// Ctrl+]: Indent lines
				if (!isShift && code === 'BracketRight') {
					e.preventDefault();
					e.stopPropagation();
					editor.getAction('editor.action.indentLines')?.run();
					return;
				}
			}

			// Shift+Alt+F: Format Document (in Hebrew)
			if (isShift && isAlt && !isCtrlOrCmd && code === 'KeyF') {
				e.preventDefault();
				e.stopPropagation();
				editor.getAction('editor.action.formatDocument')?.run();
				return;
			}
		});
	}

	private setupDiffModels(file: WorkspaceFile): void {
		if (!this.diffEditorInstance) return;

		this.isProgrammaticUpdate = true;
		try {
			// Modified model (Working tree)
			const modModel = this.getOrCreateModel(file);
			if (modModel.getValue() !== file.content) {
				modModel.setValue(file.content);
			}

			// Original model (HEAD baseline or disk baseline)
			const safeId = encodeURIComponent(file.id || file.path || file.name);
			const modelKey = file.isDiskDiff ? `disk_${file.id}` : file.id;
			const origUri = monaco.Uri.parse(
				`inmemory://diff-original/${file.isDiskDiff ? 'disk-' : ''}${safeId}`,
			);
			let origModel = this.originalDiffModels.get(modelKey);
			const originalText =
				file.originalContent !== undefined ? file.originalContent : file.content;

			if (!origModel || origModel.isDisposed()) {
				const existing = monaco.editor.getModel(origUri);
				if (existing && !existing.isDisposed()) {
					origModel = existing;
				} else {
					origModel = monaco.editor.createModel(originalText, file.language, origUri);
				}
				const modOpts = modModel.getOptions();
				origModel.updateOptions({
					insertSpaces: modOpts.insertSpaces,
					tabSize: modOpts.tabSize,
				});
				this.originalDiffModels.set(modelKey, origModel);
			}

			if (origModel.getValue() !== originalText) {
				origModel.setValue(originalText);
			}

			this.diffEditorInstance.setModel({
				original: origModel,
				modified: modModel,
			});

			this.diffEditorInstance.updateOptions({
				originalEditable: false,
				readOnly: !!file.readOnly,
			});

			// Clear any diagnostic error markers on diff models
			monaco.editor.setModelMarkers(origModel, 'typescript', []);
			monaco.editor.setModelMarkers(origModel, 'javascript', []);

			requestAnimationFrame(() => {
				this.diffEditorInstance?.layout();
				this.diffEditorInstance?.getOriginalEditor().layout();
				this.diffEditorInstance?.getModifiedEditor().layout();
			});
		} finally {
			this.isProgrammaticUpdate = false;
		}
	}

	public async saveDiskDiff(fileId: string): Promise<void> {
		const file = this.workspaceService.files().find((f) => f.id === fileId);
		if (!file) return;

		if (this.diffEditorInstance) {
			const modVal = this.diffEditorInstance.getModifiedEditor().getValue();
			file.content = modVal;
			const modModel = this.fileModels.get(fileId);
			if (modModel && modModel.getValue() !== modVal) {
				modModel.setValue(modVal);
			}
		}

		await this.workspaceService.saveFile(file, true);
		this.workspaceService.closeDiffView(false);
	}

	public async discardDiskDiff(fileId: string): Promise<void> {
		const file = this.workspaceService.files().find((f) => f.id === fileId);
		if (!file) return;

		let diskContent = file.savedContent;
		try {
			if (isTauriApp() && file.fsPath) {
				diskContent = await invoke<string>('read_file_text', { filePath: file.fsPath });
			} else if (file.handle && typeof file.handle.getFile === 'function') {
				const fileObj = await file.handle.getFile();
				diskContent = await fileObj.text();
			} else if (file.rawFile) {
				diskContent = await file.rawFile.text();
			}
		} catch (e) {
			console.warn('Failed to read live disk content on discard, using savedContent:', e);
		}

		if (diskContent === undefined) {
			diskContent = file.savedContent ?? '';
		}

		await this.workspaceService.reloadFileWithContent(file, diskContent);
		const modModel = this.fileModels.get(fileId);
		if (modModel) {
			modModel.setValue(diskContent);
		}
		this.workspaceService.closeDiffView(false);
	}

	public discardChanges(fileId: string): void {
		this.workspaceService.revertFile(fileId);
		const file = this.workspaceService.files().find((f) => f.id === fileId);
		if (file) {
			const modModel = this.fileModels.get(fileId);
			if (modModel && file.originalContent !== undefined) {
				modModel.setValue(file.originalContent);
			}
			this.workspaceService.closeDiffView();
		}
	}

	public nextDiff(): void {
		if (!this.diffEditorInstance) return;
		const changes = this.diffEditorInstance.getLineChanges();
		if (!changes || changes.length === 0) return;

		let nextIdx = this.currentDiffIndex() + 1;
		if (nextIdx > changes.length) {
			nextIdx = 1;
		}
		this.goToDiffIndex(nextIdx);
	}

	public prevDiff(): void {
		if (!this.diffEditorInstance) return;
		const changes = this.diffEditorInstance.getLineChanges();
		if (!changes || changes.length === 0) return;

		let prevIdx = this.currentDiffIndex() - 1;
		if (prevIdx < 1) {
			prevIdx = changes.length;
		}
		this.goToDiffIndex(prevIdx);
	}

	public getDiffFileTooltip(diffFile: WorkspaceFile): string {
		if (!diffFile) return '';
		if (diffFile.fsPath) {
			return diffFile.fsPath;
		}
		const nativeRoot = this.workspaceService.nativeWorkspacePath();
		if (nativeRoot && diffFile.path) {
			const cleanRoot = nativeRoot.replace(/[/\\]+$/, '');
			const cleanRel = diffFile.path.replace(/^[/\\]+/, '');
			return `${cleanRoot}/${cleanRel}`;
		}
		return diffFile.path || diffFile.name;
	}

	public triggerFind(): void {
		if (this.activeFileIsBinary()) {
			this.openHexFind();
			return;
		}
		if (this.isFullPreview() || (this.isPreviewActive() && this.previewFindVisible())) {
			this.openPreviewFind();
			return;
		}
		if (this.workspaceService.diffModeActive() && this.diffEditorInstance) {
			const modified = this.diffEditorInstance.getModifiedEditor();
			modified.focus();
			modified.getAction('actions.find')?.run();
			return;
		}
		if (this.editorInstance) {
			this.editorInstance.focus();
			this.editorInstance.getAction('actions.find')?.run();
		}
	}

	public openPreviewFind(): void {
		this.previewFindVisible.set(true);
		setTimeout(() => {
			this.previewFindInputRef?.nativeElement?.select();
			this.previewFindInputRef?.nativeElement?.focus();
		}, 50);
	}

	public closePreviewFind(): void {
		this.previewFindVisible.set(false);
		this.previewFindQuery = '';
		this.clearPreviewHighlights();
		this.previewFindMatches = [];
		this.previewFindTotal.set(0);
		this.previewFindCurrent.set(0);
	}

	public onPreviewFindInput(val: string): void {
		this.previewFindQuery = val;
		const query = val.trim();
		if (!query) {
			this.clearPreviewHighlights();
			this.previewFindMatches = [];
			this.previewFindTotal.set(0);
			this.previewFindCurrent.set(0);
			return;
		}

		let container: HTMLElement | null = null;
		if (this.isCurrentHtml()) {
			const iframe = this.htmlPreviewIframeRef?.nativeElement;
			if (iframe && iframe.contentDocument) {
				container = iframe.contentDocument.body;
				this.ensureIframeHighlightStyles(iframe.contentDocument);
			}
		} else {
			container = this.markdownBodyRef?.nativeElement ?? null;
		}

		if (!container) return;

		this.previewFindMatches = this.highlightPreviewMatches(container, query);
		this.previewFindTotal.set(this.previewFindMatches.length);
		this.previewFindCurrent.set(0);

		if (this.previewFindMatches.length > 0) {
			this.activatePreviewMatch(0);
		}
	}

	public nextPreviewFind(): void {
		const total = this.previewFindMatches.length;
		if (total === 0) return;
		const next = (this.previewFindCurrent() + 1) % total;
		this.activatePreviewMatch(next);
	}

	public prevPreviewFind(): void {
		const total = this.previewFindMatches.length;
		if (total === 0) return;
		const prev = (this.previewFindCurrent() - 1 + total) % total;
		this.activatePreviewMatch(prev);
	}

	private activatePreviewMatch(index: number): void {
		if (index < 0 || index >= this.previewFindMatches.length) return;
		const prevEl = this.previewFindMatches[this.previewFindCurrent()];
		prevEl?.classList.remove('current');

		const currEl = this.previewFindMatches[index];
		if (currEl) {
			currEl.classList.add('current');
			currEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
		}
		this.previewFindCurrent.set(index);
	}

	private clearPreviewHighlights(): void {
		let container: HTMLElement | null = null;
		if (this.isCurrentHtml()) {
			const iframe = this.htmlPreviewIframeRef?.nativeElement;
			if (iframe && iframe.contentDocument) {
				container = iframe.contentDocument.body;
			}
		} else {
			container = this.markdownBodyRef?.nativeElement ?? null;
		}
		if (!container) return;

		const marks = container.querySelectorAll('mark.preview-match');
		marks.forEach((mark) => {
			const parent = mark.parentNode;
			if (parent) {
				parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
				parent.normalize();
			}
		});
	}

	private ensureIframeHighlightStyles(doc: Document): void {
		if (doc.getElementById('vide-preview-find-styles')) return;
		const style = doc.createElement('style');
		style.id = 'vide-preview-find-styles';
		style.textContent = `
			mark.preview-match {
				background-color: rgba(255, 235, 59, 0.45) !important;
				color: inherit !important;
				border-radius: 2px !important;
				padding: 1px 2px !important;
			}
			mark.preview-match.current {
				background-color: #ff9800 !important;
				color: #000000 !important;
				outline: 2px solid #e65100 !important;
			}
		`;
		doc.head?.appendChild(style);
	}

	private highlightPreviewMatches(root: HTMLElement, query: string): HTMLElement[] {
		this.clearPreviewHighlights();
		if (!query) return [];

		const matches: HTMLElement[] = [];
		const qLower = query.toLowerCase();

		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
		const textNodes: Text[] = [];
		let currentNode = walker.nextNode();
		while (currentNode) {
			textNodes.push(currentNode as Text);
			currentNode = walker.nextNode();
		}

		for (const node of textNodes) {
			const parent = node.parentNode;
			if (
				!parent ||
				parent.nodeName === 'SCRIPT' ||
				parent.nodeName === 'STYLE' ||
				(parent as HTMLElement).classList?.contains('preview-match')
			) {
				continue;
			}

			const val = node.nodeValue || '';
			const lower = val.toLowerCase();
			let lastIdx = 0;
			let matchIdx = lower.indexOf(qLower, lastIdx);
			if (matchIdx === -1) continue;

			const frag = document.createDocumentFragment();
			while (matchIdx !== -1) {
				if (matchIdx > lastIdx) {
					frag.appendChild(document.createTextNode(val.substring(lastIdx, matchIdx)));
				}
				const mark = document.createElement('mark');
				mark.className = 'preview-match';
				mark.textContent = val.substring(matchIdx, matchIdx + query.length);
				frag.appendChild(mark);
				matches.push(mark);

				lastIdx = matchIdx + query.length;
				matchIdx = lower.indexOf(qLower, lastIdx);
			}
			if (lastIdx < val.length) {
				frag.appendChild(document.createTextNode(val.substring(lastIdx)));
			}
			parent.replaceChild(frag, node);
		}

		return matches;
	}

	public onPreviewKeydown(event: KeyboardEvent): void {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
			event.preventDefault();
			event.stopPropagation();
			this.openPreviewFind();
		} else if (event.key === 'Escape' && this.previewFindVisible()) {
			event.preventDefault();
			this.closePreviewFind();
		}
	}

	public openHexFind(): void {
		this.hexFindVisible.set(true);
		setTimeout(() => {
			this.hexFindInputRef?.nativeElement?.select();
			this.hexFindInputRef?.nativeElement?.focus();
		}, 50);
	}

	public closeHexFind(): void {
		this.hexFindVisible.set(false);
		this.hexFindQuery = '';
		this.hexMatchIndices.set([]);
		this.currentHexMatchPos.set(0);
	}

	public onHexFindInput(val: string, binFile: WorkspaceFile): void {
		this.hexFindQuery = val;
		const rawQuery = val.trim().toLowerCase();
		if (!rawQuery || !binFile.hexData?.lines) {
			this.hexMatchIndices.set([]);
			this.currentHexMatchPos.set(0);
			return;
		}

		const cleanHexQuery = rawQuery.replace(/[\s:]+/g, '');
		const lines = binFile.hexData.lines;
		const matches: number[] = [];

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const asciiLower = line.ascii.toLowerCase();
			const hexCombined = (line.hex_part1 + ' ' + line.hex_part2).toLowerCase();
			const hexStripped = (line.hex_part1 + line.hex_part2).toLowerCase().replace(/\s+/g, '');
			const offsetLower = line.offset.toLowerCase();

			if (
				asciiLower.includes(rawQuery) ||
				hexCombined.includes(rawQuery) ||
				hexStripped.includes(cleanHexQuery) ||
				offsetLower.includes(rawQuery)
			) {
				matches.push(i);
			}
		}

		this.hexMatchIndices.set(matches);
		this.currentHexMatchPos.set(0);

		if (matches.length > 0) {
			this.scrollHexMatchIntoView(matches[0]);
		}
	}

	public nextHexMatch(): void {
		const indices = this.hexMatchIndices();
		if (indices.length === 0) return;
		const next = (this.currentHexMatchPos() + 1) % indices.length;
		this.currentHexMatchPos.set(next);
		this.scrollHexMatchIntoView(indices[next]);
	}

	public prevHexMatch(): void {
		const indices = this.hexMatchIndices();
		if (indices.length === 0) return;
		const prev = (this.currentHexMatchPos() - 1 + indices.length) % indices.length;
		this.currentHexMatchPos.set(prev);
		this.scrollHexMatchIntoView(indices[prev]);
	}

	private scrollHexMatchIntoView(lineIndex: number): void {
		const el = document.getElementById(`hex-row-${lineIndex}`);
		el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	}

	public isHexRowMatched(idx: number): boolean {
		return this.hexMatchIndices().includes(idx);
	}

	public isHexRowActiveMatch(idx: number): boolean {
		const indices = this.hexMatchIndices();
		if (indices.length === 0) return false;
		return indices[this.currentHexMatchPos()] === idx;
	}

	public onBinaryKeydown(event: KeyboardEvent): void {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
			event.preventDefault();
			event.stopPropagation();
			this.openHexFind();
		} else if (event.key === 'Escape' && this.hexFindVisible()) {
			event.preventDefault();
			this.closeHexFind();
		}
	}

	public triggerReplace(): void {
		if (this.workspaceService.diffModeActive() && this.diffEditorInstance) {
			const modified = this.diffEditorInstance.getModifiedEditor();
			modified.focus();
			modified.getAction('editor.action.startFindReplaceAction')?.run();
			return;
		}
		if (this.editorInstance) {
			this.editorInstance.focus();
			this.editorInstance.getAction('editor.action.startFindReplaceAction')?.run();
		}
	}

	public triggerGotoLine(): void {
		if (this.workspaceService.diffModeActive() && this.diffEditorInstance) {
			const modified = this.diffEditorInstance.getModifiedEditor();
			modified.focus();
			modified.getAction('editor.action.gotoLine')?.run();
			return;
		}
		if (this.editorInstance) {
			this.editorInstance.focus();
			this.editorInstance.getAction('editor.action.gotoLine')?.run();
		}
	}

	public goToDiffIndex(index: number): void {
		if (!this.diffEditorInstance) return;
		const changes = this.diffEditorInstance.getLineChanges();
		if (!changes || changes.length === 0 || index < 1 || index > changes.length) return;

		this.currentDiffIndex.set(index);
		const change = changes[index - 1];

		const modifiedLine =
			change.modifiedStartLineNumber > 0
				? change.modifiedStartLineNumber
				: change.modifiedEndLineNumber;
		const originalLine =
			change.originalStartLineNumber > 0
				? change.originalStartLineNumber
				: change.originalEndLineNumber;

		const modifiedEditor = this.diffEditorInstance.getModifiedEditor();
		const originalEditor = this.diffEditorInstance.getOriginalEditor();

		if (modifiedLine > 0) {
			modifiedEditor.revealLineInCenter(modifiedLine);
			modifiedEditor.setPosition({ lineNumber: modifiedLine, column: 1 });
			modifiedEditor.focus();
		} else if (originalLine > 0) {
			originalEditor.revealLineInCenter(originalLine);
			originalEditor.setPosition({ lineNumber: originalLine, column: 1 });
			originalEditor.focus();
		}
	}

	public updateActiveDiffIndex(lineNumber?: number, isOriginal = false): void {
		if (!this.diffEditorInstance) return;
		const changes = this.diffEditorInstance.getLineChanges();
		if (!changes || changes.length === 0) {
			this.currentDiffIndex.set(0);
			return;
		}

		let targetLine = lineNumber;
		if (targetLine === undefined) {
			const pos = this.diffEditorInstance.getModifiedEditor().getPosition();
			if (pos) {
				targetLine = pos.lineNumber;
				isOriginal = false;
			} else {
				const origPos = this.diffEditorInstance.getOriginalEditor().getPosition();
				if (origPos) {
					targetLine = origPos.lineNumber;
					isOriginal = true;
				}
			}
		}

		if (targetLine === undefined) {
			const ranges = this.diffEditorInstance.getModifiedEditor().getVisibleRanges();
			if (ranges && ranges.length > 0) {
				targetLine = ranges[0].startLineNumber;
			} else {
				return;
			}
		}

		// 1. Check if targetLine is within a diff change block
		let foundIndex = -1;
		for (let i = 0; i < changes.length; i++) {
			const ch = changes[i];
			const start = isOriginal ? ch.originalStartLineNumber : ch.modifiedStartLineNumber;
			const end = isOriginal ? ch.originalEndLineNumber : ch.modifiedEndLineNumber;
			const s = start > 0 ? start : (isOriginal ? ch.originalEndLineNumber : ch.modifiedEndLineNumber);
			const e = end >= s ? end : s;

			if (targetLine >= s && targetLine <= e) {
				foundIndex = i + 1;
				break;
			}
		}

		// 2. If not directly inside, find the closest chunk
		if (foundIndex === -1) {
			let minDiff = Infinity;
			for (let i = 0; i < changes.length; i++) {
				const ch = changes[i];
				const start = isOriginal ? ch.originalStartLineNumber : ch.modifiedStartLineNumber;
				const s = start > 0 ? start : (isOriginal ? ch.originalEndLineNumber : ch.modifiedEndLineNumber);
				const diff = Math.abs(targetLine - (s > 0 ? s : 1));
				if (diff < minDiff) {
					minDiff = diff;
					foundIndex = i + 1;
				}
			}
		}

		if (foundIndex > 0) {
			this.currentDiffIndex.set(foundIndex);
		}
	}

	private updateActiveDiffIndexFromScroll(): void {
		if (!this.diffEditorInstance) return;
		const changes = this.diffEditorInstance.getLineChanges();
		if (!changes || changes.length === 0) {
			this.currentDiffIndex.set(0);
			return;
		}

		const ranges = this.diffEditorInstance.getModifiedEditor().getVisibleRanges();
		if (!ranges || ranges.length === 0) return;

		const startLine = ranges[0].startLineNumber;
		const endLine = ranges[0].endLineNumber;

		for (let i = 0; i < changes.length; i++) {
			const ch = changes[i];
			const s =
				ch.modifiedStartLineNumber > 0
					? ch.modifiedStartLineNumber
					: ch.modifiedEndLineNumber;
			if (s >= startLine && s <= endLine) {
				this.currentDiffIndex.set(i + 1);
				return;
			}
		}

		const midLine = Math.floor((startLine + endLine) / 2);
		this.updateActiveDiffIndex(midLine, false);
	}

	@HostListener('window:keydown.escape')
	public onGlobalEscape(): void {
		this.clearHighlight();
	}

	public applyHighlight(start: number, end: number): void {
		if (!this.editorInstance) return;
		this.editorInstance.revealRangeInCenter(
			new monaco.Range(start, 1, end, 1),
			monaco.editor.ScrollType.Smooth,
		);
		this.editorInstance.setPosition({ lineNumber: start, column: 1 });
		this.editorInstance.focus();

		if (this.highlightDecorations) {
			this.highlightDecorations.clear();
		}

		this.highlightDecorations = this.editorInstance.createDecorationsCollection([
			{
				range: new monaco.Range(start, 1, end, 1),
				options: {
					isWholeLine: true,
					className: 'vide-highlight-yellow',
					marginClassName: 'vide-highlight-gutter',
					overviewRuler: {
						color: 'rgba(250, 204, 21, 0.8)',
						position: monaco.editor.OverviewRulerLane.Full,
					},
					minimap: {
						color: 'rgba(250, 204, 21, 0.8)',
						position: monaco.editor.MinimapPosition.Inline,
					},
				},
			},
		]);
	}

	public clearHighlight(): void {
		if (this.highlightDecorations) {
			this.highlightDecorations.clear();
			this.highlightDecorations = null;
		}
	}

	private switchToFile(file: WorkspaceFile): void {
		if (!this.editorInstance) return;
		if (file.isBinary || file.language === 'binary' || isBinaryFile(file.name)) {
			if (this.editorInstance.getModel()) {
				this.editorInstance.setModel(null);
			}
			this.currentActiveFileId = null;
			return;
		}

		// Save view state of outgoing file before switching
		if (this.currentActiveFileId && this.currentActiveFileId !== file.id) {
			this.saveCurrentFileViewState(this.currentActiveFileId);
		}

		this.isProgrammaticUpdate = true;
		try {
			const model = this.getOrCreateModel(file);
			const isSwitchingModel = this.editorInstance.getModel() !== model;
			if (isSwitchingModel) {
				this.clearHighlight();
				this.editorInstance.setModel(model);
				this.currentActiveFileId = file.id;

				// Restore saved view state (cursor position, scroll position, selections)
				this.restoreFileViewState(file);
				this.editorInstance.focus();
			} else {
				this.currentActiveFileId = file.id;
			}
			const content = file.content ?? '';
			if (model.getValue() !== content) {
				const wasEmpty = model.getValue().length === 0;
				const currentVs = wasEmpty ? null : this.editorInstance.saveViewState();
				model.setValue(content);
				if (wasEmpty) {
					this.restoreFileViewState(file);
				} else if (currentVs) {
					this.editorInstance.restoreViewState(currentVs);
				}
				if (!file.isIndentationCustom) {
					const defInsertSpaces = this.workspaceService.defaultIndentType() === 'spaces';
					const defTabSize = this.workspaceService.defaultTabSize();
					model.detectIndentation(defInsertSpaces, defTabSize);
				}
			}

			// Detect language from content if currently plaintext
			const currentContent = file.content ?? model.getValue();
			if ((!file.language || file.language === 'plaintext') && currentContent) {
				const detected = detectLanguage(file.name, currentContent);
				if (detected !== 'plaintext' && detected !== file.language) {
					file.language = detected;
					monaco.editor.setModelLanguage(model, detected);
					untracked(() => {
						this.workspaceService.updateFileLanguage(file.id, detected);
					});
				}
			}

			this.syncIndentationFromModel(model, file);
		} catch (err) {
			console.error('Error switching to file in Monaco:', err);
		} finally {
			this.isProgrammaticUpdate = false;
		}

		const hl = untracked(() => this.workspaceService.pendingHighlight());
		if (hl && (hl.fileId === file.id || hl.fileId === file.path)) {
			setTimeout(() => {
				this.applyHighlight(hl.highlightStart, hl.highlightEnd);
				this.workspaceService.pendingHighlight.set(null);
			}, 20);
		}

		const jump = untracked(() => this.workspaceService.pendingLineJump());
		if (jump && (!jump.fileId || jump.fileId === file.id || jump.fileId === file.path)) {
			setTimeout(() => {
				if (this.editorInstance && this.currentActiveFileId === file.id) {
					this.editorInstance.revealLineInCenter(jump.lineNumber);
					this.editorInstance.setPosition({
						lineNumber: jump.lineNumber,
						column: jump.column || 1,
					});
					this.editorInstance.focus();
					this.workspaceService.pendingLineJump.set(null);
				}
			}, 30);
		}

		this.editorInstance.layout();
		requestAnimationFrame(() => {
			this.editorInstance?.layout();
		});
		setTimeout(() => {
			this.editorInstance?.layout();
		}, 50);
	}

	private getOrCreateModel(file: WorkspaceFile): monaco.editor.ITextModel {
		let model = this.fileModels.get(file.id);
		if (!model || model.isDisposed()) {
			const safeId = encodeURIComponent(file.id || file.path || file.name);
			const uri = monaco.Uri.parse(`inmemory://workspace/${safeId}`);
			const existing = monaco.editor.getModel(uri);

			let initialLang = file.language || 'plaintext';
			if (initialLang === 'plaintext' && file.content) {
				const detected = detectLanguage(file.name, file.content);
				if (detected !== 'plaintext') {
					initialLang = detected;
					file.language = detected;
				}
			}

			const textModel: monaco.editor.ITextModel =
				existing && !existing.isDisposed()
					? existing
					: monaco.editor.createModel(file.content ?? '', initialLang, uri);

			if (file.isIndentationCustom && file.tabSize !== undefined) {
				textModel.updateOptions({
					insertSpaces: file.indentType === 'spaces',
					tabSize: file.tabSize,
				});
			} else {
				const ecRules = this.editorConfigService.getPropertiesForFile(
					file.name || file.path,
				);
				const defInsertSpaces = ecRules.indentStyle
					? ecRules.indentStyle === 'spaces'
					: this.workspaceService.defaultIndentType() === 'spaces';
				const defTabSize = ecRules.indentSize || this.workspaceService.defaultTabSize();
				textModel.detectIndentation(defInsertSpaces, defTabSize);
			}

			textModel.onDidChangeOptions(() => {
				const active = this.workspaceService.activeFile();
				if (active && active.id === file.id) {
					this.syncIndentationFromModel(textModel, active);
				}
			});

			model = textModel;
			this.fileModels.set(file.id, model);
		}
		return model;
	}

	private syncIndentationFromModel(model: monaco.editor.ITextModel, file: WorkspaceFile): void {
		const opts = model.getOptions();
		const type: 'tabs' | 'spaces' = opts.insertSpaces ? 'spaces' : 'tabs';
		const size = opts.tabSize;
		file.indentType = type;
		file.tabSize = size;
		queueMicrotask(() => {
			this.workspaceService.syncActiveIndentation(type, size);
		});
	}

	private detectSourceIndent(
		model: monaco.editor.ITextModel,
		fallbackSize = 4,
	): { isTabs: boolean; indentSize: number; tabLines: number; spaceLines: number } {
		let tabLines = 0;
		let spaceLines = 0;
		const indentCounts = new Map<number, number>();

		const lineCount = Math.min(model.getLineCount(), 1000);
		for (let i = 1; i <= lineCount; i++) {
			const line = model.getLineContent(i);
			const match = line.match(/^([ \t]+)/);
			if (!match) continue;
			const leading = match[1];
			if (leading.startsWith('\t')) {
				tabLines++;
			} else if (leading.startsWith(' ')) {
				spaceLines++;
				const count = leading.match(/^ +/)?.[0].length || 0;
				if (count > 0) {
					indentCounts.set(count, (indentCounts.get(count) || 0) + 1);
				}
			}
		}

		if (tabLines > spaceLines) {
			return { isTabs: true, indentSize: 1, tabLines, spaceLines };
		}

		let modulo2Only = 0;
		let modulo4Count = 0;
		for (const [spaces, count] of indentCounts.entries()) {
			if (spaces % 2 === 0 && spaces % 4 !== 0) {
				modulo2Only += count;
			} else if (spaces % 4 === 0) {
				modulo4Count += count;
			}
		}

		let indentSize = fallbackSize;
		if (modulo2Only > modulo4Count) {
			indentSize = 2;
		} else if (modulo4Count > 0) {
			indentSize = 4;
		} else if (modulo2Only > 0) {
			indentSize = 2;
		}

		return { isTabs: false, indentSize, tabLines, spaceLines };
	}

	private convertModelIndentation(
		model: monaco.editor.ITextModel,
		targetType: 'tabs' | 'spaces',
		targetTabSize: number,
		fromType?: 'tabs' | 'spaces',
		fromSize?: number,
	): void {
		const detected = this.detectSourceIndent(model, fromSize || 4);
		let sourceIsTabs = fromType ? fromType === 'tabs' : detected.isTabs;
		if (detected.tabLines > 0 && detected.spaceLines === 0) {
			sourceIsTabs = true;
		} else if (detected.spaceLines > 0 && detected.tabLines === 0) {
			sourceIsTabs = false;
		}

		const sourceIndentSize = fromSize || detected.indentSize || 4;

		const lineCount = model.getLineCount();
		const edits: monaco.editor.ISingleEditOperation[] = [];

		for (let i = 1; i <= lineCount; i++) {
			const line = model.getLineContent(i);
			const match = line.match(/^([ \t]+)/);
			if (!match) continue;

			const currentLeading = match[1];
			let newLeading = '';

			if (targetType === 'tabs') {
				if (sourceIsTabs) {
					// File was already tabs; keep leading tabs and alignment spaces
					newLeading = currentLeading;
				} else {
					// File was spaces (or mixed); convert space levels into tabs
					let tabCount = 0;
					let spaceCount = 0;
					for (const ch of currentLeading) {
						if (ch === '\t') tabCount++;
						else if (ch === ' ') spaceCount++;
					}
					const totalLevels = tabCount + Math.floor(spaceCount / sourceIndentSize);
					const leftoverSpaces = spaceCount % sourceIndentSize;
					newLeading = '\t'.repeat(totalLevels) + ' '.repeat(leftoverSpaces);
				}
			} else {
				// targetType === 'spaces'
				if (sourceIsTabs) {
					// Convert leading tabs to targetTabSize spaces
					let tabCount = 0;
					let idx = 0;
					while (idx < currentLeading.length && currentLeading[idx] === '\t') {
						tabCount++;
						idx++;
					}
					const trailing = currentLeading.substring(idx);
					newLeading = ' '.repeat(tabCount * targetTabSize) + trailing;
				} else {
					// Re-indent from sourceIndentSize to targetTabSize
					let tabCount = 0;
					let spaceCount = 0;
					for (const ch of currentLeading) {
						if (ch === '\t') tabCount++;
						else if (ch === ' ') spaceCount++;
					}
					const totalLevels = tabCount + Math.floor(spaceCount / sourceIndentSize);
					const leftoverSpaces = spaceCount % sourceIndentSize;
					newLeading = ' '.repeat(totalLevels * targetTabSize + leftoverSpaces);
				}
			}

			if (newLeading !== currentLeading) {
				edits.push({
					range: new monaco.Range(i, 1, i, currentLeading.length + 1),
					text: newLeading,
				});
			}
		}

		if (edits.length > 0) {
			model.pushEditOperations([], edits, () => null);
			const newContent = model.getValue();
			const active = this.workspaceService.activeFile();
			if (active) {
				active.content = newContent;
				active.isModified = true;
				this.workspaceService.updateContent(active.id, newContent);
			}
			const fromLabel = sourceIsTabs ? 'Tabs' : `${sourceIndentSize} Spaces`;
			const toLabel = targetType === 'tabs' ? 'Tabs' : `${targetTabSize} Spaces`;
			this.workspaceService.showNotification(
				`✓ Converted ${edits.length} line(s) from ${fromLabel} to ${toLabel}`,
			);
		} else {
			const toLabel =
				targetType === 'tabs' ? `Tabs (size ${targetTabSize})` : `${targetTabSize} Spaces`;
			this.workspaceService.showNotification(`Indentation set to ${toLabel}`);
		}

		model.updateOptions({
			insertSpaces: targetType === 'spaces',
			tabSize: targetTabSize,
		});
		this.editorInstance?.updateOptions({
			insertSpaces: targetType === 'spaces',
			tabSize: targetTabSize,
		});

		const active = this.workspaceService.activeFile();
		if (active) {
			active.indentType = targetType;
			active.tabSize = targetTabSize;
			active.isIndentationCustom = true;
		}
		this.workspaceService.syncActiveIndentation(targetType, targetTabSize);
	}

	public zoomImgIn(): void {
		const next = Math.min(5.0, Math.round((this.imageZoom() + 0.2) * 10) / 10);
		this.imageZoom.set(next);
	}

	public zoomImgOut(): void {
		const next = Math.max(0.2, Math.round((this.imageZoom() - 0.2) * 10) / 10);
		this.imageZoom.set(next);
	}

	public resetImgZoom(): void {
		this.imageZoom.set(1.0);
	}

	public fitImgToWindow(): void {
		this.imageZoom.set(0.85);
	}

	public onImgWheel(event: WheelEvent): void {
		event.preventDefault();
		if (event.deltaY < 0) {
			this.zoomImgIn();
		} else {
			this.zoomImgOut();
		}
	}

	public onImgLoad(event: Event): void {
		const img = event.target as HTMLImageElement;
		if (img) {
			this.imageDimensions.set({
				width: img.naturalWidth,
				height: img.naturalHeight,
			});
		}
	}

	public formatFileSize(bytes?: number): string {
		if (!bytes) return '';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}

	public loadMoreHex(file: WorkspaceFile): void {
		this.workspaceService.loadMoreHex(file);
	}

	public onStartResizePreview(event: MouseEvent): void {
		event.preventDefault();
		this.isResizingPreview.set(true);

		const stageEl = this.editorContainer.nativeElement.parentElement;
		if (!stageEl) return;

		const onMouseMove = (e: MouseEvent) => {
			const rect = stageEl.getBoundingClientRect();
			if (rect.width <= 0) return;
			const offsetX = e.clientX - rect.left;
			let percent = (offsetX / rect.width) * 100;
			percent = Math.max(20, Math.min(80, percent));
			this.previewSplitPercent.set(Math.round(percent * 10) / 10);
		};

		const onMouseUp = () => {
			this.isResizingPreview.set(false);
			window.removeEventListener('mousemove', onMouseMove);
			window.removeEventListener('mouseup', onMouseUp);
			this.editorInstance?.layout();
		};

		window.addEventListener('mousemove', onMouseMove);
		window.addEventListener('mouseup', onMouseUp);
	}

	private registerAiCodeActions(): void {
		const supportedLanguages = [
			'omniflux',
			'php',
			'typescript',
			'javascript',
			'c',
			'cpp',
			'python',
			'rust',
			'json',
			'html',
			'css',
			'shell',
			'perl',
		];

		// Register global handler for AI syntax quick-fix command
		monaco.editor.registerCommand(
			'vide.ai.applySyntaxFix',
			async (
				_accessor: any,
				uri: monaco.Uri,
				range: monaco.IRange,
				message: string,
				lang: string,
			) => {
				const model = monaco.editor.getModel(uri);
				if (!model) return;

				const snippet = model.getValueInRange(range);
				this.workspaceService.showNotification('✨ AI is repairing syntax error...');
				const fixed = await this.aiService.fixSyntaxError(snippet, message, lang);
				if (fixed && fixed.trim().length > 0) {
					model.pushEditOperations(
						[],
						[
							{
								range: range,
								text: fixed,
								forceMoveMarkers: true,
							},
						],
						() => null,
					);
					this.workspaceService.showNotification('✓ Syntax error fixed by AI');
				} else {
					this.workspaceService.showNotification('Could not generate syntax fix');
				}
			},
		);

		for (const lang of supportedLanguages) {
			monaco.languages.registerCodeActionProvider(lang, {
				provideCodeActions: (model, _range, context) => {
					if (!this.aiService.isEnabled() || !this.aiService.isServerOnline()) {
						return { actions: [], dispose: () => {} };
					}

					const markers = context.markers.filter(
						(m) =>
							m.severity === monaco.MarkerSeverity.Error ||
							m.severity === monaco.MarkerSeverity.Warning,
					);

					if (markers.length === 0) {
						return { actions: [], dispose: () => {} };
					}

					const actions: monaco.languages.CodeAction[] = [];

					for (const marker of markers) {
						const startLine = Math.max(1, marker.startLineNumber - 2);
						const endLine = Math.min(model.getLineCount(), marker.endLineNumber + 2);
						const snippetRange = new monaco.Range(
							startLine,
							1,
							endLine,
							model.getLineMaxColumn(endLine),
						);

						actions.push({
							title: `✨ AI Fix: ${marker.message.substring(0, 55)}`,
							kind: 'quickfix',
							isPreferred: true,
							isAI: true,
							diagnostics: [marker],
							command: {
								id: 'vide.ai.applySyntaxFix',
								title: 'Apply AI Syntax Fix',
								arguments: [model.uri, snippetRange, marker.message, lang],
							},
						});
					}

					return {
						actions,
						dispose: () => {},
					};
				},
			});
		}
	}

	private async propagateEditPattern(ed: monaco.editor.ICodeEditor): Promise<void> {
		if (!this.aiService.isEnabled() || !this.aiService.isServerOnline()) {
			this.workspaceService.showNotification('AI server is offline. Check AI Settings.');
			return;
		}

		const model = ed.getModel();
		const selection = ed.getSelection();
		if (!model || !selection) return;

		let originalLine = '';
		let editedLine = '';
		let targetRange: monaco.Range | null = null;
		let targetLines: string[] = [];

		// Case 1: Multi-line selection. Line 1 is the template/edited line, remainder are targets.
		if (selection.startLineNumber < selection.endLineNumber) {
			const startLine = selection.startLineNumber;
			const endLine = selection.endLineNumber;
			editedLine = model.getLineContent(startLine);

			// Try to find originalLine from savedContent if available
			const activeFile = this.workspaceService.activeFile();
			const savedLines = activeFile?.savedContent ? activeFile.savedContent.split('\n') : [];
			originalLine = savedLines[startLine - 1] || editedLine;

			for (let ln = startLine + 1; ln <= endLine; ln++) {
				targetLines.push(model.getLineContent(ln));
			}
			targetRange = new monaco.Range(
				startLine + 1,
				1,
				endLine,
				model.getLineMaxColumn(endLine),
			);
		} else {
			// Case 2: Cursor on a single line.
			const currentLineNum = selection.positionLineNumber;
			editedLine = model.getLineContent(currentLineNum);

			const activeFile = this.workspaceService.activeFile();
			const savedLines = activeFile?.savedContent ? activeFile.savedContent.split('\n') : [];
			originalLine = savedLines[currentLineNum - 1] || '';

			if (!originalLine || originalLine === editedLine) {
				this.workspaceService.showNotification(
					'Select the edited line and target lines, or edit a saved line to propagate pattern.',
				);
				return;
			}

			// Collect next 1 to 5 non-empty lines as targets
			const maxLine = Math.min(model.getLineCount(), currentLineNum + 5);
			for (let ln = currentLineNum + 1; ln <= maxLine; ln++) {
				const content = model.getLineContent(ln);
				if (content.trim().length > 0) {
					targetLines.push(content);
				} else {
					break; // Stop at empty lines
				}
			}

			if (targetLines.length === 0) {
				this.workspaceService.showNotification(
					'No following lines found to propagate pattern.',
				);
				return;
			}

			const endTargetLine = currentLineNum + targetLines.length;
			targetRange = new monaco.Range(
				currentLineNum + 1,
				1,
				endTargetLine,
				model.getLineMaxColumn(endTargetLine),
			);
		}

		this.workspaceService.showNotification('✨ AI is propagating edit pattern...');
		const transformed = await this.aiService.suggestPatternEdits(
			originalLine,
			editedLine,
			targetLines,
		);

		if (transformed && transformed.length === targetLines.length && targetRange) {
			model.pushEditOperations(
				[],
				[
					{
						range: targetRange,
						text: transformed.join('\n'),
						forceMoveMarkers: true,
					},
				],
				() => null,
			);
			this.workspaceService.showNotification(
				`✓ AI pattern applied to ${transformed.length} line(s)`,
			);
		} else {
			this.workspaceService.showNotification('Could not propagate edit pattern');
		}
	}
}

class AiThinkingWidget implements monaco.editor.IContentWidget {
	public static readonly ID = 'vide.ai.thinking.widget';
	private readonly domNode: HTMLElement;

	constructor(
		private readonly editor: monaco.editor.IStandaloneCodeEditor,
		private readonly isGeneratingFn: () => boolean,
	) {
		this.domNode = document.createElement('div');
		this.domNode.className = 'monaco-ai-thinking-widget';
		this.domNode.innerHTML = `
      <div class="monaco-ai-thinking-pill" title="AI is thinking...">
        <span class="ai-widget-sparkle">✨</span>
        <span class="ai-widget-text">Thinking...</span>
      </div>
    `;
	}

	getId(): string {
		return AiThinkingWidget.ID;
	}

	getDomNode(): HTMLElement {
		return this.domNode;
	}

	getPosition(): monaco.editor.IContentWidgetPosition | null {
		if (!this.isGeneratingFn()) {
			this.domNode.style.display = 'none';
			return null;
		}

		const pos = this.editor.getPosition();
		if (!pos) {
			this.domNode.style.display = 'none';
			return null;
		}

		this.domNode.style.display = '';
		return {
			position: pos,
			preference: [
				monaco.editor.ContentWidgetPositionPreference.ABOVE,
				monaco.editor.ContentWidgetPositionPreference.BELOW,
			],
		};
	}
}
