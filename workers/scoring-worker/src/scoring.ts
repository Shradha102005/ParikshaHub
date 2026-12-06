export interface AnswerKeyQuestionRule {
  questionNumber: number;
  correctOptions: string[];
  isDropped: boolean;
  marksCorrect: number;
  marksWrong: number;
}

export interface QuestionBreakdownItem {
  questionNumber: number;
  candidateAnswer: string | null;
  correctOptions: string[];
  isDropped: boolean;
  outcome: 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED_AWARDED';
  marksAwarded: number;
}

export interface EvaluatedScoreResult {
  rawMarks: number;
  maxMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedAwardedCount: number;
  questionBreakdown: QuestionBreakdownItem[];
}

function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function evaluateSheetResponses(
  questions: AnswerKeyQuestionRule[],
  responses: Record<string, string | null | undefined>,
): EvaluatedScoreResult {
  const ordered = [...questions].sort((a, b) => a.questionNumber - b.questionNumber);
  let rawQuarterMarks = 0;
  let maxQuarterMarks = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedAwardedCount = 0;
  const questionBreakdown: QuestionBreakdownItem[] = [];

  for (const q of ordered) {
    const posQ = Math.round(q.marksCorrect * 4);
    const negQ = Math.round(q.marksWrong * 4);
    maxQuarterMarks += posQ;

    const rawAns = responses[String(q.questionNumber)];
    const candidateAnswer =
      typeof rawAns === 'string' && rawAns.trim() !== '' ? rawAns.trim().toUpperCase() : null;

    if (q.isDropped) {
      droppedAwardedCount += 1;
      rawQuarterMarks += posQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: true,
        outcome: 'DROPPED_AWARDED',
        marksAwarded: q.marksCorrect,
      });
      continue;
    }

    if (candidateAnswer === null) {
      blankCount += 1;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer: null,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'BLANK',
        marksAwarded: 0,
      });
      continue;
    }

    if (q.correctOptions.includes(candidateAnswer)) {
      correctCount += 1;
      rawQuarterMarks += posQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'CORRECT',
        marksAwarded: q.marksCorrect,
      });
    } else {
      wrongCount += 1;
      rawQuarterMarks += negQ;
      questionBreakdown.push({
        questionNumber: q.questionNumber,
        candidateAnswer,
        correctOptions: q.correctOptions,
        isDropped: false,
        outcome: 'WRONG',
        marksAwarded: q.marksWrong,
      });
    }
  }

  return {
    rawMarks: round2(rawQuarterMarks / 4),
    maxMarks: round2(maxQuarterMarks / 4),
    correctCount,
    wrongCount,
    blankCount,
    droppedAwardedCount,
    questionBreakdown,
  };
}
