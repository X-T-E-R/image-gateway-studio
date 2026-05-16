import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from './types'
import { createDefaultFalProfile, createDefaultOpenAIProfile, DEFAULT_SETTINGS, normalizeSettings } from './lib/apiProfiles'
import type { StoredImage, StoredImageThumbnail, TaskRecord } from './types'
import { getSelectedImageMentionLabel } from './lib/promptImageMentions'
import { MANAGED_GATEWAY_PROFILE_ID, MANAGED_GATEWAY_PLACEHOLDER_KEY } from './lib/managedGatewayProfile'
vi.mock('./lib/db', () => {
  const tasks = new Map<string, TaskRecord>()
  const images = new Map<string, StoredImage>()
  const thumbnails = new Map<string, StoredImageThumbnail>()
  let imageSeq = 0

  return {
    CURRENT_THUMBNAIL_VERSION: 2,
    getAllTasks: async () => [...tasks.values()],
    putTask: async (task: TaskRecord) => {
      tasks.set(task.id, task)
      return task.id
    },
    deleteTask: async (id: string) => {
      tasks.delete(id)
    },
    clearTasks: async () => {
      tasks.clear()
    },
    getImage: async (id: string) => images.get(id),
    getImageThumbnail: async (id: string) => thumbnails.get(id),
    getStoredFreshImageThumbnail: async (id: string) => thumbnails.get(id),
    getAllImageIds: async () => [...images.keys()],
    getAllImages: async () => [...images.values()],
    putImage: async (image: StoredImage) => {
      images.set(image.id, image)
      return image.id
    },
    putImageThumbnail: async (thumbnail: StoredImageThumbnail) => {
      thumbnails.set(thumbnail.id, thumbnail)
      return thumbnail.id
    },
    deleteImage: async (id: string) => {
      images.delete(id)
      thumbnails.delete(id)
    },
    clearImages: async () => {
      images.clear()
      thumbnails.clear()
    },
    storeImage: async (dataUrl: string, source: StoredImage['source'] = 'upload') => {
      const id = `stored-image-${++imageSeq}`
      images.set(id, { id, dataUrl, source, createdAt: Date.now() })
      return id
    },
  }
})
vi.mock('./lib/api', () => ({
  callImageApi: vi.fn(async () => ({
    images: [],
    rawImageUrls: [],
    actualParams: {},
    actualParamsList: [],
    revisedPrompts: [],
  })),
}))
vi.mock('./lib/adminApi', () => ({
  adminApiUrl: (path: string) => path,
  MANAGED_GATEWAY_BASE_URL: '/api/gateway/v1',
  adminApi: {
    createUserTask: vi.fn(async () => null),
    updateUserTask: vi.fn(async () => null),
    deleteUserTask: vi.fn(async () => null),
    userTasks: vi.fn(async () => null),
  },
}))
import { clearImages, putImage } from './lib/db'
import { editOutputs, getPersistedState, getTaskApiProfile, markInterruptedOpenAIRunningTasks, reuseConfig, submitTask, useStore } from './store'
import { adminApi } from './lib/adminApi'

const imageA = { id: 'image-a', dataUrl: 'data:image/png;base64,a' }
const imageB = { id: 'image-b', dataUrl: 'data:image/png;base64,b' }

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-a',
    prompt: 'prompt',
    params: { ...DEFAULT_PARAMS },
    inputImageIds: [],
    maskTargetImageId: null,
    maskImageId: null,
    outputImages: [],
    status: 'done',
    error: null,
    createdAt: 1,
    finishedAt: 2,
    elapsed: 1,
    ...overrides,
  }
}

describe('mask draft lifecycle in store actions', () => {
  beforeEach(() => {
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      prompt: 'prompt',
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      detailTaskId: null,
      lightboxImageId: null,
      lightboxImageList: [],
      showSettings: false,
      toast: null,
      confirmDialog: null,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('preserves an existing mask when quick edit-output adds outputs as references', async () => {
    const maskDraft = {
      targetImageId: imageA.id,
      maskDataUrl: 'data:image/png;base64,mask',
      updatedAt: 1,
    }
    useStore.setState({
      inputImages: [imageA],
      maskDraft,
    })

    await editOutputs(task({ outputImages: [imageA.id] }))

    expect(useStore.getState().maskDraft).toEqual(maskDraft)
  })

  it('clears an invalid mask draft when submit cannot find the mask target image', async () => {
    useStore.setState({
      inputImages: [imageA],
      maskDraft: {
        targetImageId: 'missing-image',
        maskDataUrl: 'data:image/png;base64,mask',
        updatedAt: 1,
      },
    })

    await submitTask()

    expect(useStore.getState().maskDraft).toBeNull()
  })

  it('preserves selected image mentions when replacing a mask target with an equivalent image id', () => {
    const replacement = { id: 'image-a-replacement', dataUrl: imageA.dataUrl }
    const prompt = `参考 ${getSelectedImageMentionLabel(0)} 生成`
    useStore.setState({
      prompt,
      inputImages: [imageA, imageB],
    })

    useStore.getState().setInputImages([replacement, imageB], {
      equivalentImageIds: { [imageA.id]: replacement.id },
    })

    const state = useStore.getState()
    expect(state.inputImages.map((img) => img.id)).toEqual([replacement.id, imageB.id])
    expect(state.prompt).toBe(prompt)
  })
})

describe('interrupted OpenAI running tasks', () => {
  it('marks legacy and OpenAI running tasks as interrupted', () => {
    const now = 10_000
    const legacyRunning = task({ id: 'legacy-running', status: 'running', createdAt: 1_000, finishedAt: null, elapsed: null })
    const openAIRunning = task({ id: 'openai-running', apiProvider: 'openai', status: 'running', createdAt: 2_000, finishedAt: null, elapsed: null })
    const falRunning = task({ id: 'fal-running', apiProvider: 'fal', status: 'running', createdAt: 3_000, finishedAt: null, elapsed: null })
    const customAsyncRunning = task({ id: 'custom-running', apiProvider: 'custom-provider', customTaskId: 'task-1', status: 'running', createdAt: 4_000, finishedAt: null, elapsed: null })
    const doneTask = task({ id: 'done-task', apiProvider: 'openai', status: 'done' })

    const result = markInterruptedOpenAIRunningTasks([legacyRunning, openAIRunning, falRunning, customAsyncRunning, doneTask], now)

    expect(result.interruptedTasks.map((item) => item.id)).toEqual(['legacy-running', 'openai-running'])
    expect(result.tasks.find((item) => item.id === 'legacy-running')).toMatchObject({
      status: 'error',
      error: expect.stringContaining('请求中断'),
      finishedAt: now,
      elapsed: 9_000,
    })
    expect(result.tasks.find((item) => item.id === 'openai-running')).toMatchObject({
      status: 'error',
      error: expect.stringContaining('请求中断'),
      finishedAt: now,
      elapsed: 8_000,
    })
    expect(result.tasks.find((item) => item.id === 'fal-running')).toEqual(falRunning)
    expect(result.tasks.find((item) => item.id === 'custom-running')).toEqual(customAsyncRunning)
    expect(result.tasks.find((item) => item.id === 'done-task')).toEqual(doneTask)
  })
})

describe('input persistence setting', () => {
  beforeEach(() => {
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      prompt: 'prompt',
      inputImages: [imageA],
      dismissedCodexCliPrompts: [],
    })
  })

  it('persists input when restart input restore is enabled', () => {
    const persisted = getPersistedState(useStore.getState())

    expect(persisted.prompt).toBe('prompt')
    expect(persisted.inputImages).toEqual([{ id: imageA.id, dataUrl: '' }])
  })

  it('omits input when restart input restore is disabled', () => {
    useStore.setState({ settings: { ...DEFAULT_SETTINGS, persistInputOnRestart: false } })

    const persisted = getPersistedState(useStore.getState())

    expect(persisted).not.toHaveProperty('prompt')
    expect(persisted).not.toHaveProperty('inputImages')
  })

  it('writes empty input when persisted input is cleared', () => {
    useStore.setState({ prompt: '', inputImages: [] })

    const persisted = getPersistedState(useStore.getState())

    expect(persisted.prompt).toBe('')
    expect(persisted.inputImages).toEqual([])
  })
})

describe('reused task API profile', () => {
  const openaiProfile = createDefaultOpenAIProfile({ id: 'openai-profile', apiKey: 'openai-key' })
  const falProfile = createDefaultFalProfile({ id: 'fal-profile', name: 'fal 配置', apiKey: 'fal-key' })

  beforeEach(() => {
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [openaiProfile, falProfile],
        activeProfileId: openaiProfile.id,
        reuseTaskApiProfileTemporarily: true,
      }),
      prompt: '',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      showSettings: false,
      toast: null,
      reusedTaskApiProfileId: null,
      reusedTaskApiProfileName: null,
      reusedTaskApiProfileMissing: false,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('resolves a task API profile by stored profile id', () => {
    const resolved = getTaskApiProfile(useStore.getState().settings, task({ apiProvider: 'fal', apiProfileId: falProfile.id }))

    expect(resolved?.id).toBe(falProfile.id)
  })

  it('reuses the task API profile temporarily without switching the active profile', async () => {
    await reuseConfig(task({
      apiProvider: 'fal',
      apiProfileId: falProfile.id,
      params: { ...DEFAULT_PARAMS, n: 8, size: 'auto', quality: 'auto' },
    }))

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(openaiProfile.id)
    expect(state.reusedTaskApiProfileId).toBe(falProfile.id)
    expect(state.params).toMatchObject({ n: 4, size: '1360x1024', quality: 'high' })
    expect(state.showToast).toHaveBeenCalledWith('已临时复用该任务的 API 配置「fal 配置」', 'success')
  })

  it('keeps selected image mentions when reusing a task with different current input images', async () => {
    await clearImages()
    await putImage(imageA)
    await putImage(imageB)
    const taskPrompt = `参考 ${getSelectedImageMentionLabel(1)} 生成`

    useStore.setState({
      prompt: `当前 ${getSelectedImageMentionLabel(1)}`,
      inputImages: [
        { id: 'current-x', dataUrl: 'data:image/png;base64,x' },
        { id: 'current-y', dataUrl: 'data:image/png;base64,y' },
      ],
    })

    await reuseConfig(task({
      apiProvider: 'openai',
      apiProfileId: openaiProfile.id,
      prompt: taskPrompt,
      inputImageIds: [imageA.id, imageB.id],
    }))

    const state = useStore.getState()
    expect(state.inputImages.map((img) => img.id)).toEqual([imageA.id, imageB.id])
    expect(state.prompt).toBe(taskPrompt)
  })

  it('reuses raw prompt and restores current managed template and group selections', async () => {
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        managedGatewayGroups: [{ id: 'group-1', name: '绘画渠道', enabled: true }],
        managedPromptTemplates: [{ id: 'template-1', scope: 'shared', name: '电影模板', body: 'Style {{prompt}}', enabled: true }],
        selectedManagedGatewayGroupId: '',
        selectedPromptTemplateId: '',
      }),
    })

    await reuseConfig(task({
      prompt: 'Style raw prompt',
      rawPrompt: 'raw prompt',
      submittedPrompt: 'Style raw prompt',
      gatewayGroupId: 'group-1',
      gatewayGroupName: '绘画渠道',
      promptTemplateId: 'template-1',
      promptTemplateName: '电影模板',
    }))

    const state = useStore.getState()
    expect(state.prompt).toBe('raw prompt')
    expect(state.settings.selectedManagedGatewayGroupId).toBe('group-1')
    expect(state.settings.selectedPromptTemplateId).toBe('template-1')
  })

  it('clears unavailable managed template and group selections during reuse', async () => {
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        managedGatewayGroups: [{ id: 'group-1', name: '禁用渠道', enabled: false }],
        managedPromptTemplates: [{ id: 'template-1', scope: 'shared', name: '禁用模板', body: 'Style {{prompt}}', enabled: false }],
        selectedManagedGatewayGroupId: '',
        selectedPromptTemplateId: '',
      }),
    })

    await reuseConfig(task({
      rawPrompt: 'raw prompt',
      gatewayGroupId: 'group-1',
      gatewayGroupName: '禁用渠道',
      promptTemplateId: 'template-1',
      promptTemplateName: '禁用模板',
    }))

    const state = useStore.getState()
    expect(state.prompt).toBe('raw prompt')
    expect(state.settings.selectedManagedGatewayGroupId).toBe('')
    expect(state.settings.selectedPromptTemplateId).toBe('')
    expect(state.showToast).toHaveBeenCalledWith('提示词模板「禁用模板」已不可用', 'info')
    expect(state.showToast).toHaveBeenCalledWith('渠道「禁用渠道」已不可用', 'info')
  })

  it('falls back to the submitted prompt when reusing older managed tasks without rawPrompt', async () => {
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        managedGatewayGroups: [{ id: 'group-1', name: '绘画渠道', enabled: true }],
        managedPromptTemplates: [{ id: 'template-1', scope: 'shared', name: '电影模板', body: 'Style {{prompt}}', enabled: true }],
        selectedManagedGatewayGroupId: '',
        selectedPromptTemplateId: '',
      }),
    })

    await reuseConfig(task({
      prompt: 'legacy submitted prompt',
      gatewayGroupId: 'group-1',
      promptTemplateId: 'template-1',
    }))

    const state = useStore.getState()
    expect(state.prompt).toBe('legacy submitted prompt')
    expect(state.settings.selectedManagedGatewayGroupId).toBe('group-1')
    expect(state.settings.selectedPromptTemplateId).toBe('template-1')
  })

  it('clears temporary reuse when switching current settings to the reused API profile', async () => {
    await reuseConfig(task({ apiProvider: 'fal', apiProfileId: falProfile.id }))

    useStore.getState().setSettings({ activeProfileId: falProfile.id })

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(falProfile.id)
    expect(state.reusedTaskApiProfileId).toBeNull()
    expect(state.reusedTaskApiProfileMissing).toBe(false)
  })

  it('normalizes reused params to the current API profile when temporary reuse is disabled', async () => {
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        reuseTaskApiProfileTemporarily: false,
      }),
    })

    await reuseConfig(task({
      apiProvider: 'fal',
      apiProfileId: falProfile.id,
      params: { ...DEFAULT_PARAMS, n: 8, size: 'auto', quality: 'auto' },
    }))

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(openaiProfile.id)
    expect(state.reusedTaskApiProfileId).toBeNull()
    expect(state.params).toMatchObject({ n: 8, size: 'auto', quality: 'auto' })
  })

  it('asks whether to submit with current API profile when the reused API profile is missing', async () => {
    await reuseConfig(task({ apiProvider: 'fal', apiProfileId: 'missing-profile' }))

    const state = useStore.getState()
    expect(state.tasks).toEqual([])
    expect(state.setConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: '找不到 API 配置',
      message: '找不到复用任务所使用的 API 配置「未知配置」，要使用当前的 API 配置「默认」提交任务吗？',
      confirmText: '使用当前配置提交',
      cancelText: '放弃提交',
    }))
    expect(state.showSettings).toBe(false)
  })
})

describe('managed prompt template task submission', () => {
  beforeEach(() => {
    vi.mocked(adminApi.createUserTask).mockClear()
    const managedProfile = createDefaultOpenAIProfile({
      id: MANAGED_GATEWAY_PROFILE_ID,
      name: '托管网关',
      baseUrl: '/api/gateway/v1',
      apiKey: MANAGED_GATEWAY_PLACEHOLDER_KEY,
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [managedProfile],
        activeProfileId: MANAGED_GATEWAY_PROFILE_ID,
        managedGatewayGroups: [{ id: 'group-1', name: '绘画渠道', enabled: true }],
        selectedManagedGatewayGroupId: 'group-1',
        managedPromptTemplates: [{ id: 'template-1', scope: 'shared', name: '电影模板', body: 'Style: {{prompt}} / {{quality}}', enabled: true }],
        selectedPromptTemplateId: 'template-1',
      }),
      prompt: 'a castle',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS, quality: 'high' },
      tasks: [],
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('stores raw and submitted prompts plus selected managed metadata', async () => {
    await submitTask()

    const created = useStore.getState().tasks[0]
    expect(created.rawPrompt).toBe('a castle')
    expect(created.submittedPrompt).toBe('Style: a castle / high')
    expect(created.prompt).toBe('Style: a castle / high')
    expect(created.gatewayGroupId).toBe('group-1')
    expect(created.gatewayGroupName).toBe('绘画渠道')
    expect(created.promptTemplateId).toBe('template-1')
    expect(created.promptTemplateName).toBe('电影模板')
    expect(adminApi.createUserTask).toHaveBeenCalledWith(expect.objectContaining({
      rawPrompt: 'a castle',
      submittedPrompt: 'Style: a castle / high',
      gatewayGroupId: 'group-1',
      promptTemplateId: 'template-1',
    }))
  })
})
