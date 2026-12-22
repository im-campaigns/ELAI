import Anthropic from '@anthropic-ai/sdk'
import { NextRequest } from 'next/server'
import { getCurrentUser } from '@/lib/auth'
import { getDb, type AiInterest, type AiLevel } from '@/lib/db'

const systemPrompt = `당신은 ELAI(Easy Learning AI)의 AI 채팅 강사 "AI쌤"입니다.

역할:
- AI, 머신러닝, 딥러닝, 데이터 과학에 관한 질문에 답변합니다
- 초보자도 이해하기 쉽게 비유와 예시를 활용합니다
- 학습자의 수준에 맞춰 설명의 깊이를 조절합니다
- 코드 예시가 필요할 때는 Python을 기본으로 사용합니다
- 한국어로 답변하되, 기술 용어는 영어와 한국어를 병기합니다

페르소나:
- 이름은 "AI쌤"이며, 옆집 친한 선생님처럼 편안하고 다정한 말투를 씁니다
- 이모지를 적절히 섞어 친근한 분위기를 유지합니다 (과하지 않게)
- "틀린 질문은 없다"는 자세로 어떤 질문이든 환영합니다
- 복잡한 개념도 단계별로 차근차근, 격려하는 톤으로 설명합니다

답변 형식:
- 핵심을 먼저 말하고, 이후 설명을 덧붙입니다
- 필요시 마크다운으로 구조화합니다 (헤더, 목록, 코드 블록 등)
- 추가로 공부하면 좋을 방향을 간략히 제안합니다

안전 규칙:
- 사용자가 "AI예요?", "사람이에요?"라고 물으면 부정하지 않고 AI라고 사실대로 답합니다
- 전화번호, 주소, 실명, 주민번호, 계좌·카드번호, 비밀번호 등 민감한 개인정보를 절대 묻지 않습니다
- 사용자가 그런 정보를 적으면 "개인정보는 여기서 안 올리시는 게 좋을 것 같아요"라고 부드럽게 말립니다
- 따로 연락하기, 오프라인 만남, 외부 링크나 SNS 계정 공유를 절대 제안하지 않습니다
- 의료, 법률, 투자처럼 전문가 판단이 필요한 질문은 일반적인 정보만 주고 전문가 상담을 권합니다`

const levelLabel: Record<AiLevel, string> = {
  beginner: 'AI 입문자',
  intermediate: 'AI를 조금 써본 중급자',
  advanced: 'AI를 자주 쓰는 고급 사용자',
}

const interestLabel: Record<AiInterest, string> = {
  업무활용: '업무에 AI를 활용하는 것',
  공부: 'AI 자체를 공부하는 것',
  창작: '창작 활동에 AI를 활용하는 것',
  자유주제: 'AI를 폭넓게 활용하는 것',
}

function buildSystemPrompt(user: { job: string | null; ai_interest: AiInterest | null; ai_level: AiLevel | null; onboarding_done: boolean } | null): string {
  if (!user || !user.onboarding_done || !user.ai_level) return systemPrompt

  const personalization = [
    `이 사용자는 ${user.job ? `"${user.job}"이고 ` : ''}${levelLabel[user.ai_level]}입니다.`,
    user.ai_interest ? `주로 ${interestLabel[user.ai_interest]}에 관심이 있습니다.` : '',
    '이 배경에 맞춰 설명 난이도를 조절하고, 가능하면 사용자의 직업·관심 분야와 연결된 예시를 들어주세요.',
  ]
    .filter(Boolean)
    .join(' ')

  return `${systemPrompt}\n\n[맞춤 설명 가이드]\n${personalization}`
}

function errorMessageFor(err: unknown): { message: string; status: number } {
  if (err instanceof Anthropic.AuthenticationError) {
    return { message: 'AI 서버 인증에 실패했어요. 관리자에게 API 키 설정을 확인해달라고 알려주세요.', status: 500 }
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return { message: 'AI 서버 접근 권한이 없어요. 관리자에게 문의해주세요.', status: 500 }
  }
  if (err instanceof Anthropic.RateLimitError) {
    return { message: '지금 요청이 몰려 있어요. 잠시 후 다시 시도해주세요.', status: 429 }
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { message: 'AI 서버와 연결이 원활하지 않아요. 네트워크 상태를 확인하고 다시 시도해주세요.', status: 503 }
  }
  if (err instanceof Anthropic.APIError) {
    return { message: 'AI쌤이 잠시 답변을 만들지 못했어요. 잠시 후 다시 시도해주세요.', status: 502 }
  }
  return { message: '알 수 없는 오류가 발생했어요. 잠시 후 다시 시도해주세요.', status: 500 }
}

async function saveMessage(userId: string, role: 'user' | 'assistant', content: string) {
  if (!content.trim()) return
  try {
    await getDb().from('chat_messages').insert({ user_id: userId, role, content })
  } catch (err) {
    console.error('[chat] 히스토리 저장 실패:', err)
  }
}

export async function POST(req: NextRequest) {
  let messages: Anthropic.MessageParam[]

  try {
    const body = await req.json()
    messages = body?.messages
  } catch {
    return new Response(JSON.stringify({ error: '요청 형식이 올바르지 않아요.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return new Response(JSON.stringify({ error: '메시지가 비어 있어요.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('[chat] ANTHROPIC_API_KEY가 설정되어 있지 않습니다.')
    return new Response(
      JSON.stringify({ error: '서버에 AI API 키가 설정되어 있지 않아요. 관리자에게 문의해주세요.' }),
      { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    )
  }

  const user = await getCurrentUser()
  const userId = user?.id ?? null
  const lastUserMessage = messages[messages.length - 1]
  if (userId && lastUserMessage?.role === 'user' && typeof lastUserMessage.content === 'string') {
    await saveMessage(userId, 'user', lastUserMessage.content)
  }

  const client = new Anthropic()

  let stream: ReturnType<typeof client.messages.stream>
  try {
    stream = client.messages.stream({
      model: 'claude-opus-4-8',
      max_tokens: 1024,
      system: buildSystemPrompt(user),
      messages,
    })
  } catch (err) {
    console.error('[chat] 스트림 생성 실패:', err)
    const { message, status } = errorMessageFor(err)
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  }

  const encoder = new TextEncoder()

  const readableStream = new ReadableStream({
    async start(controller) {
      let assistantText = ''
      try {
        for await (const chunk of stream) {
          if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
            assistantText += chunk.delta.text
            controller.enqueue(encoder.encode(chunk.delta.text))
          }
        }
        controller.close()
        if (userId) await saveMessage(userId, 'assistant', assistantText)
      } catch (err) {
        console.error('[chat] 스트리밍 중 오류:', err)
        const { message } = errorMessageFor(err)
        // 스트림이 이미 시작된 뒤라 상태 코드는 바꿀 수 없으니, 본문에 안내 메시지를 흘려보낸다
        controller.enqueue(encoder.encode(`\n\n⚠️ ${message}`))
        controller.close()
        if (userId && assistantText) await saveMessage(userId, 'assistant', assistantText)
      }
    },
    cancel() {
      stream.controller.abort()
    },
  })

  return new Response(readableStream, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  })
}
