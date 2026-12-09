import { Router } from 'express';
import { getOverview, listOrders, listCustomers, getCustomer, getAnalytics, searchKnowledgeBase } from '../services/intelligenceService.js';

export function createIntelligenceRouter(db, { getReferenceDate = () => new Date(), answerUrl = process.env.BREW_BUDDY_URL || 'http://127.0.0.1:3101/answer' } = {}) {
  const router = Router();
  router.get('/overview', (_req,res,next)=>{ try { res.json(getOverview(db,{referenceDate:getReferenceDate()})); } catch(e){next(e);} });
  router.get('/orders', (req,res,next)=>{ try { res.json(listOrders(db,{status:req.query.status||'all', delayed:req.query.delayed==='true',page:req.query.page,limit:req.query.limit,referenceDate:getReferenceDate()})); } catch(e){next(e);} });
  router.get('/customers', (req,res,next)=>{ try { res.json(listCustomers(db,{q:req.query.q,page:req.query.page,limit:req.query.limit,referenceDate:getReferenceDate()})); } catch(e){next(e);} });
  router.get('/customers/:phone', (req,res,next)=>{ try { const result=getCustomer(db,req.params.phone); if(!result)return res.status(404).json({error:'Customer not found.'}); res.json(result); } catch(e){next(e);} });
  router.get('/analytics', (_req,res,next)=>{ try { res.json(getAnalytics(db,{referenceDate:getReferenceDate()})); } catch(e){next(e);} });
  router.get('/knowledge-base', (req,res,next)=>{ try { const entries=searchKnowledgeBase(db,{q:req.query.q,category:req.query.category}); const categories=[...new Set(searchKnowledgeBase(db).map(e=>e.topic))].sort(); res.json({entries,categories}); } catch(e){next(e);} });
  router.post('/brew-buddy/answer', async (req,res,next)=>{
    try {
      const question=typeof req.body?.question==='string'?req.body.question.trim():'';
      const mode=req.body?.mode==='ticket_reply'?'ticket_reply':'customer';
      if(!question || question.length>1000) return res.status(400).json({error:'Question must be between 1 and 1,000 characters.'});
      let upstream;
      try { upstream=await fetch(answerUrl,{method:'POST',headers:{'Content-Type':'application/json','X-DailyBrew-Internal-Token':process.env.BREW_BUDDY_INTERNAL_TOKEN||''},body:JSON.stringify({question,mode})}); }
      catch { return res.status(503).json({error:'Brew Buddy service is unavailable. Start the application with npm start and check the service status.'}); }
      let result={}; try { result=await upstream.json(); } catch {}
      if(!upstream.ok) return res.status(upstream.status).json({error:result.error||'Brew Buddy service request failed.'});
      res.json(result);
    } catch(e){next(e);}
  });
  router.post('/brew-buddy/feedback',(req,res,next)=>{
    try {
      const {question,answer,helpful,retrieved_ids=[]}=req.body||{};
      if(typeof question!=='string'||!question.trim()||question.length>1000||typeof answer!=='string'||!answer.trim()||answer.length>10000||typeof helpful!=='boolean'||!Array.isArray(retrieved_ids)||retrieved_ids.length>3||retrieved_ids.some(x=>typeof x!=='string'||x.length>40)) return res.status(400).json({error:'Invalid feedback payload.'});
      const result=db.prepare('INSERT INTO ai_feedback(question,answer,helpful,retrieved_ids,created_at) VALUES(?,?,?,?,?)').run(question.trim(),answer.trim(),helpful?1:0,JSON.stringify(retrieved_ids),getReferenceDate().toISOString().slice(0,19));
      res.status(201).json({ok:true,id:result.lastInsertRowid});
    }catch(e){next(e);}
  });
  return router;
}
